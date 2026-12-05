"""Word timing with WhisperX's wav2vec2 alignment models.

The whole song is passed through the alignment model once, in chunks of at most 30
seconds (so memory use does not depend on the song's length), giving one emission
matrix on a fixed 20 ms grid. Every lyric line is then force-aligned on its own inside
its time window with WhisperX's CTC trellis and backtracking. The same matrix serves the
fallback that aligns the complete lyrics against the complete song in one pass.
"""
from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Any, Callable, Sequence

SAMPLE_RATE = 16000
FRAME_SAMPLES = 320  # wav2vec2 hop: 20 ms
FRAME_SEC = FRAME_SAMPLES / SAMPLE_RATE
CHUNK_SEC = 30
CONTEXT_SEC = 2


@dataclass
class WordTiming:
    start: float
    end: float
    score: float


class Aligner:
    """A loaded wav2vec2 CTC model plus the emissions of one song."""

    def __init__(self, model: Any, metadata: dict[str, Any], device: str, model_name: str) -> None:
        self.model = model
        self.device = device
        self.model_name = model_name
        self.language = metadata["language"]
        self.model_type = metadata["type"]
        self.dictionary: dict[str, int] = metadata["dictionary"]
        self.blank_id = 0
        for char, code in self.dictionary.items():
            if char in ("[pad]", "<pad>"):
                self.blank_id = code
        self.emission: Any = None  # torch.Tensor (frames, vocab + 1): last column is the wildcard
        self.wildcard_id = -1

    # -- emissions

    def compute_emissions(self, audio: Any, progress: Callable[[float], None] | None = None) -> None:
        """Run the model over ``audio`` (float32 mono 16 kHz numpy array) chunk by chunk."""
        import numpy as np
        import torch

        total = int(len(audio))
        n_frames = max(1, total // FRAME_SAMPLES)
        chunk = CHUNK_SEC * SAMPLE_RATE
        context = CONTEXT_SEC * SAMPLE_RATE
        context_frames = context // FRAME_SAMPLES
        pieces: list[Any] = []
        position = 0
        while position < total:
            end = min(total, position + chunk)
            lo = max(0, position - context)
            hi = min(total, end + context)
            segment = np.ascontiguousarray(audio[lo:hi], dtype=np.float32)
            if len(segment) < 400:  # shorter than the model's receptive field
                segment = np.pad(segment, (0, 400 - len(segment)))
            wave = torch.from_numpy(segment).unsqueeze(0).to(self.device)
            with torch.inference_mode():
                if self.model_type == "torchaudio":
                    out, _ = self.model(wave)
                else:
                    out = self.model(wave).logits
                out = torch.log_softmax(out.float(), dim=-1)[0].cpu()
            skip = (position - lo) // FRAME_SAMPLES
            want = max(1, -(-(end - position) // FRAME_SAMPLES))
            part = out[skip : skip + want]
            if part.shape[0] < want:  # the model yields one frame fewer at the very end
                pad = out[-1:].expand(want - part.shape[0], -1) if out.shape[0] else torch.zeros((want - part.shape[0], out.shape[1]))
                part = torch.cat([part, pad], dim=0)
            pieces.append(part)
            position = end
            if progress:
                progress(position / total)
            del wave, out
        emission = torch.cat(pieces, dim=0)[: max(n_frames, 1)]
        # Wildcard column for characters the model does not know (digits, foreign letters):
        # the best non-blank score of each frame, as WhisperX does.
        mask = torch.ones(emission.size(1), dtype=torch.bool)
        mask[self.blank_id] = False
        wildcard = emission[:, mask].max(dim=1).values
        self.emission = torch.cat([emission, wildcard.unsqueeze(1)], dim=1)
        self.wildcard_id = self.emission.size(1) - 1
        del context_frames

    @property
    def duration(self) -> float:
        return 0.0 if self.emission is None else self.emission.size(0) * FRAME_SEC

    # -- text

    def tokens_for(self, words: Sequence[str]) -> tuple[list[int], list[int]]:
        """Token ids for the words joined by the model's word separator, and each token's word index (-1 = separator)."""
        separator = self.dictionary.get("|")
        tokens: list[int] = []
        owner: list[int] = []
        for index, word in enumerate(words):
            text = unicodedata.normalize("NFKC", word).lower().replace("’", "'").replace("`", "'")
            ids: list[int] = []
            for char in text:
                if char in self.dictionary and char not in ("|", "[pad]", "<pad>", "<s>", "</s>", "<unk>", "[unk]"):
                    ids.append(self.dictionary[char])
                elif char.isalnum():
                    ids.append(self.wildcard_id)
                # punctuation and symbols are not sung
            if not ids:
                continue
            if tokens and separator is not None:
                tokens.append(separator)
                owner.append(-1)
            tokens.extend(ids)
            owner.extend([index] * len(ids))
        return tokens, owner

    # -- alignment

    def align_words(self, words: Sequence[str], start: float, end: float) -> list[WordTiming | None] | None:
        """Force-align ``words`` inside ``[start, end]`` seconds.

        Returns one entry per word (None for a word with nothing alignable), or None
        when the window is too short for the text or the path search fails.

        The score of a word is the mean probability the model gives its letters at the
        frames where each letter starts. (WhisperX's own per-word score also averages
        the "hold" frames, which are scored by the blank symbol and stay high even when
        the text is not what is being sung; the onset score is close to 1 for the right
        words and close to 0 for wrong ones.)
        """
        from whisperx.alignment import backtrack, get_trellis

        if self.emission is None or not words:
            return None
        f1 = max(0, int(start / FRAME_SEC))
        f2 = min(self.emission.size(0), int(end / FRAME_SEC + 0.999))
        tokens, owner = self.tokens_for(words)
        if not tokens or f2 - f1 <= len(tokens):
            return None
        emission = self.emission[f1:f2]
        trellis = get_trellis(emission, tokens, self.blank_id)
        path = backtrack(trellis, emission, tokens, self.blank_id)
        if path is None:
            return None

        first_frame: dict[int, int] = {}
        last_frame: dict[int, int] = {}
        onset: dict[int, float] = {}
        for point in path:  # in time order
            index = point.token_index
            if index not in first_frame:
                first_frame[index] = point.time_index
                onset[index] = float(point.score)
            last_frame[index] = point.time_index + 1
        if len(first_frame) != len(tokens):
            return None

        out: list[WordTiming | None] = [None] * len(words)
        by_word: dict[int, list[int]] = {}
        for token_index, word_index in enumerate(owner):
            if word_index >= 0:
                by_word.setdefault(word_index, []).append(token_index)
        offset = f1 * FRAME_SEC
        for word_index, token_indices in by_word.items():
            known = [onset[t] for t in token_indices if tokens[t] != self.wildcard_id]
            # Letters the model does not know say nothing about the fit.
            score = sum(known) / len(known) if known else 0.3
            out[word_index] = WordTiming(
                start=offset + first_frame[token_indices[0]] * FRAME_SEC,
                end=offset + last_frame[token_indices[-1]] * FRAME_SEC,
                score=float(max(0.0, min(1.0, score))),
            )
        return out

    def release(self) -> None:
        self.model = None
        self.emission = None


def load_aligner(language: str, device: str, *, offline: bool) -> Aligner:
    """Load WhisperX's default alignment model for a language.

    Raises ``ValueError`` when WhisperX has no model for the language.
    """
    from whisperx.alignment import DEFAULT_ALIGN_MODELS_HF, DEFAULT_ALIGN_MODELS_TORCH, load_align_model

    name = DEFAULT_ALIGN_MODELS_TORCH.get(language) or DEFAULT_ALIGN_MODELS_HF.get(language)
    if name is None:
        raise ValueError(f"no alignment model for language {language!r}")
    model, metadata = load_align_model(language, device, model_cache_only=offline)
    model.eval()
    return Aligner(model, metadata, device, name)
