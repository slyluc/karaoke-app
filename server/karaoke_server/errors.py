"""One error shape for every non-2xx REST response: the contract's ``ApiError``."""
from __future__ import annotations

import logging
from typing import Any, TypeVar

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from karaoke_contracts import ApiError, ErrorCode, ErrorInfo, Model
from pydantic import ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException

log = logging.getLogger("karaoke.api")

M = TypeVar("M", bound=Model)

_STATUS_CODES = {
    400: ErrorCode.BAD_REQUEST,
    401: ErrorCode.UNAUTHORIZED,
    403: ErrorCode.FORBIDDEN,
    404: ErrorCode.NOT_FOUND,
    409: ErrorCode.CONFLICT,
    422: ErrorCode.VALIDATION_ERROR,
}

_DEFAULT_MESSAGES = {
    400: "That request could not be understood.",
    401: "This device has not joined the karaoke room. Scan the code on the karaoke screen again.",
    403: "That is only allowed on the karaoke computer itself.",
    404: "That was not found.",
    405: "That action is not available here.",
    409: "That cannot be done right now.",
    422: "Some of the details sent were not valid.",
}


class ApiException(Exception):
    """Raise anywhere in a request handler to answer with an ``ApiError``."""

    def __init__(
        self,
        status: int,
        code: ErrorCode,
        message: str,
        *,
        details: dict[str, Any] | None = None,
        retryable: bool = False,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message
        self.details, self.retryable, self.headers = details or {}, retryable, headers


def bad_request(message: str, **details: Any) -> ApiException:
    return ApiException(400, ErrorCode.BAD_REQUEST, message, details=details)


def not_found(message: str) -> ApiException:
    return ApiException(404, ErrorCode.NOT_FOUND, message)


def conflict(message: str, **details: Any) -> ApiException:
    return ApiException(409, ErrorCode.CONFLICT, message, details=details)


def forbidden(message: str = _DEFAULT_MESSAGES[403]) -> ApiException:
    return ApiException(403, ErrorCode.FORBIDDEN, message)


def error_body(
    code: ErrorCode, message: str, *, details: dict[str, Any] | None = None, retryable: bool = False
) -> dict[str, Any]:
    return ApiError(error=ErrorInfo(code=code, message=message, retryable=retryable, details=details or {})).to_json_dict()


def error_response(
    status: int,
    code: ErrorCode,
    message: str,
    *,
    details: dict[str, Any] | None = None,
    retryable: bool = False,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    return JSONResponse(error_body(code, message, details=details, retryable=retryable), status_code=status, headers=headers)


def describe_validation(exc: ValidationError) -> tuple[str, list[dict[str, str]]]:
    """A short sentence about the first problem, plus every problem for ``details.errors``."""
    problems = []
    for err in exc.errors():
        where = ".".join(str(part) for part in err.get("loc", ())) or "body"
        problems.append({"field": where, "problem": str(err.get("msg", "invalid"))})
    first = problems[0] if problems else {"field": "body", "problem": "invalid"}
    return f"{first['field']}: {first['problem']}", problems


def parse_model(model: type[M], data: Any) -> M:
    """Validate a decoded JSON body against a contract model, or answer 422."""
    try:
        return model.model_validate(data)
    except ValidationError as exc:
        message, problems = describe_validation(exc)
        raise ApiException(422, ErrorCode.VALIDATION_ERROR, message, details={"errors": problems}) from None


async def read_json(request: Request) -> Any:
    try:
        return await request.json()
    except Exception:  # invalid JSON, wrong encoding, empty body
        raise bad_request("The request body is not valid JSON.") from None


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiException)
    async def _api_exception(_: Request, exc: ApiException) -> JSONResponse:
        return error_response(
            exc.status, exc.code, exc.message, details=exc.details, retryable=exc.retryable, headers=exc.headers
        )

    @app.exception_handler(StarletteHTTPException)
    async def _http_exception(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        status = exc.status_code
        code = _STATUS_CODES.get(status, ErrorCode.INTERNAL if status >= 500 else ErrorCode.BAD_REQUEST)
        message = _DEFAULT_MESSAGES.get(status) or (exc.detail if isinstance(exc.detail, str) else "Request failed.")
        return error_response(status, code, message, headers=dict(exc.headers) if exc.headers else None)

    @app.exception_handler(RequestValidationError)
    async def _request_validation(_: Request, exc: RequestValidationError) -> JSONResponse:
        problems = []
        for err in exc.errors():
            where = ".".join(str(part) for part in err.get("loc", ()) if part != "body") or "body"
            problems.append({"field": where, "problem": str(err.get("msg", "invalid"))})
        first = problems[0] if problems else {"field": "body", "problem": "invalid"}
        return error_response(
            422, ErrorCode.VALIDATION_ERROR, f"{first['field']}: {first['problem']}", details={"errors": problems}
        )

    @app.exception_handler(Exception)
    async def _unexpected(request: Request, exc: Exception) -> JSONResponse:
        log.exception("unexpected error in %s %s", request.method, request.url.path)
        return error_response(
            500,
            ErrorCode.INTERNAL,
            "Something went wrong on the karaoke computer. Please try again.",
            details={"type": type(exc).__name__},
        )
