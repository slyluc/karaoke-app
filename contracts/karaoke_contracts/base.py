"""Base model shared by every contract type."""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict
from pydantic.alias_generators import to_camel


class Model(BaseModel):
    """Contract base class.

    Python attributes are snake_case. The wire/JSON form is camelCase, and that is
    what every schema, fixture, REST body and WebSocket payload uses. Unknown fields
    are rejected so drift between modules is caught early.
    """

    model_config = ConfigDict(
        alias_generator=to_camel,
        populate_by_name=True,
        serialize_by_alias=True,
        extra="forbid",
        # Serialised documents always carry every field, so generated TypeScript types
        # get required (possibly null) properties instead of optional ones.
        json_schema_serialization_defaults_required=True,
    )

    def to_json_dict(self) -> dict[str, Any]:
        """The wire form: camelCase keys, JSON-safe values."""
        return self.model_dump(mode="json", by_alias=True)

    def to_json_str(self, *, indent: int | None = None) -> str:
        return self.model_dump_json(by_alias=True, indent=indent)
