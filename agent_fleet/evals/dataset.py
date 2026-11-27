"""Built-in benchmark eval cases (train + held-out validation splits) with hidden golden pytest suites."""

from __future__ import annotations

from typing import List, Optional, Sequence, Tuple

from .models import EvalCase

DEFAULT_EVAL_CASES: Tuple[EvalCase, ...] = (
    # --- Train split (used to reflect on failure traces and propose prompt edits) ---
    EvalCase(
        name="math_utils",
        split="train",
        description="Fibonacci and primality checks with strict integer/bool validation.",
        prompt=(
            "Create `math_utils.py` implementing `fibonacci(n)` and `is_prime(n)` with "
            "input validation (reject booleans, non-integers with TypeError, and negative "
            "`n` in `fibonacci` with ValueError; `is_prime` returns False for integers < 2), "
            "and `test_math_utils.py` covering edge cases."
        ),
        expected_files=("math_utils.py", "test_math_utils.py"),
        golden_tests="""\
import pytest
from math_utils import fibonacci, is_prime


def test_fibonacci_values():
    assert fibonacci(0) == 0
    assert fibonacci(1) == 1
    assert fibonacci(2) == 1
    assert fibonacci(10) == 55


def test_fibonacci_validation():
    with pytest.raises(ValueError):
        fibonacci(-1)
    with pytest.raises(TypeError):
        fibonacci(3.5)
    with pytest.raises(TypeError):
        fibonacci(True)


def test_is_prime_values():
    assert is_prime(-5) is False
    assert is_prime(0) is False
    assert is_prime(1) is False
    assert is_prime(2) is True
    assert is_prime(3) is True
    assert is_prime(4) is False
    assert is_prime(29) is True
    assert is_prime(49) is False


def test_is_prime_validation():
    with pytest.raises(TypeError):
        is_prime("7")
    with pytest.raises(TypeError):
        is_prime(False)
""",
    ),
    EvalCase(
        name="text_utils",
        split="train",
        description="Slug generation and key=value parsing with whitespace and quotes.",
        prompt=(
            "Create `text_utils.py` implementing `slugify(text: str) -> str` (lowercases, "
            "replaces non-alphanumeric runs with single hyphens, strips leading/trailing hyphens, "
            "raises TypeError for non-str) and `parse_key_values(line: str) -> dict[str, str]` "
            "(parses comma-separated `key=value` pairs trimming whitespace and optional surrounding "
            "double quotes, ignoring empty segments, raising ValueError on malformed pairs without `=` "
            "or empty keys), plus `test_text_utils.py`."
        ),
        expected_files=("text_utils.py", "test_text_utils.py"),
        golden_tests="""\
import pytest
from text_utils import parse_key_values, slugify


def test_slugify_basic_and_edges():
    assert slugify("Hello, World!") == "hello-world"
    assert slugify("  Multiple   --- Spaces & Symbols!!  ") == "multiple-spaces-symbols"
    assert slugify("Python 3.13") == "python-3-13"
    assert slugify("!!!") == ""


def test_slugify_type_error():
    with pytest.raises(TypeError):
        slugify(123)


def test_parse_key_values_valid():
    assert parse_key_values("host=localhost, port=8080") == {"host": "localhost", "port": "8080"}
    assert parse_key_values('name="Agent Fleet", mode=fast, ') == {
        "name": "Agent Fleet",
        "mode": "fast",
    }
    assert parse_key_values("   ") == {}


def test_parse_key_values_invalid():
    with pytest.raises(ValueError):
        parse_key_values("missing_equals")
    with pytest.raises(ValueError):
        parse_key_values("=empty_key")
""",
    ),
    EvalCase(
        name="lru_cache",
        split="train",
        description="Fixed-capacity LRU cache with get/put eviction and capacity validation.",
        prompt=(
            "Create `lru_cache.py` implementing class `LRUCache` initialized with `capacity: int` "
            "(raises ValueError if capacity <= 0 or TypeError if not an int / is a bool), with "
            "`get(key, default=None)` (marks key as most-recently used if present) and `put(key, value)` "
            "(inserts/updates and evicts least-recently used key when over capacity) plus `__len__`, "
            "and `test_lru_cache.py`."
        ),
        expected_files=("lru_cache.py", "test_lru_cache.py"),
        golden_tests="""\
import pytest
from lru_cache import LRUCache


def test_lru_eviction_order():
    cache = LRUCache(2)
    cache.put("a", 1)
    cache.put("b", 2)
    assert cache.get("a") == 1  # 'a' is now MRU, 'b' is LRU
    cache.put("c", 3)  # evicts 'b'
    assert cache.get("b") is None
    assert cache.get("a") == 1
    assert cache.get("c") == 3
    assert len(cache) == 2


def test_lru_update_existing_key():
    cache = LRUCache(2)
    cache.put("a", 1)
    cache.put("b", 2)
    cache.put("a", 10)
    cache.put("c", 3)  # evicts 'b'
    assert cache.get("a") == 10
    assert cache.get("b") is None


def test_lru_validation():
    with pytest.raises(ValueError):
        LRUCache(0)
    with pytest.raises(ValueError):
        LRUCache(-3)
    with pytest.raises(TypeError):
        LRUCache(True)
""",
    ),
    EvalCase(
        name="intervals",
        split="train",
        description="Interval merging and overlap detection with unsorted and touching intervals.",
        prompt=(
            "Create `intervals.py` implementing `merge_intervals(intervals)` (accepts a sequence of "
            "`(start, end)` tuples/lists, raises ValueError if any `start > end`, returns sorted list "
            "of merged `(start, end)` tuples merging overlapping and touching intervals like `(1, 3)` "
            "and `(3, 5)` into `(1, 5)`) and `has_overlap(intervals) -> bool` (returns True iff any two "
            "intervals strictly overlap or touch, i.e. `next_start <= prev_end`), plus `test_intervals.py`."
        ),
        expected_files=("intervals.py", "test_intervals.py"),
        golden_tests="""\
import pytest
from intervals import has_overlap, merge_intervals


def test_merge_intervals_basic():
    assert merge_intervals([]) == []
    assert merge_intervals([(5, 7), (1, 3), (2, 4)]) == [(1, 4), (5, 7)]
    assert merge_intervals([(1, 3), (3, 5), (6, 8)]) == [(1, 5), (6, 8)]


def test_merge_intervals_invalid():
    with pytest.raises(ValueError):
        merge_intervals([(5, 2)])


def test_has_overlap():
    assert has_overlap([]) is False
    assert has_overlap([(1, 2), (3, 4)]) is False
    assert has_overlap([(1, 3), (3, 5)]) is True
    assert has_overlap([(4, 6), (1, 5)]) is True
""",
    ),
    # --- Held-out validation split (gates acceptance; never shown to optimizer LLM) ---
    EvalCase(
        name="rate_limiter",
        split="validation",
        description="Deterministic sliding-window rate limiter with injectable timestamp.",
        prompt=(
            "Create `rate_limiter.py` implementing class `SlidingWindowRateLimiter` initialized "
            "with `max_requests: int` and `window_seconds: float` (reject booleans/non-numbers with "
            "TypeError and non-positive values with ValueError), with methods `allow(now: float) -> bool` "
            "(evicts timestamps <= `now - window_seconds`; if active count < `max_requests`, records `now` "
            "and returns True, else returns False) and `remaining(now: float) -> int` (returns remaining "
            "quota at timestamp `now`), plus `test_rate_limiter.py`."
        ),
        expected_files=("rate_limiter.py", "test_rate_limiter.py"),
        golden_tests="""\
import pytest
from rate_limiter import SlidingWindowRateLimiter


def test_sliding_window_basic_and_expiry():
    limiter = SlidingWindowRateLimiter(max_requests=2, window_seconds=10.0)
    assert limiter.remaining(0.0) == 2
    assert limiter.allow(1.0) is True
    assert limiter.allow(5.0) is True
    assert limiter.remaining(5.0) == 0
    assert limiter.allow(9.0) is False
    # At t=11.0, timestamp 1.0 has expired (1.0 <= 11.0 - 10.0)
    assert limiter.remaining(11.0) == 1
    assert limiter.allow(11.0) is True
    assert limiter.allow(12.0) is False


def test_sliding_window_validation():
    with pytest.raises(ValueError):
        SlidingWindowRateLimiter(0, 5.0)
    with pytest.raises(ValueError):
        SlidingWindowRateLimiter(2, -1.0)
    with pytest.raises(TypeError):
        SlidingWindowRateLimiter(True, 5.0)
    with pytest.raises(TypeError):
        SlidingWindowRateLimiter(2, False)
""",
    ),
    EvalCase(
        name="graph_topo",
        split="validation",
        description="Deterministic Kahn topological sort with cycle detection.",
        prompt=(
            "Create `graph_utils.py` implementing `topological_sort(graph: dict[str, list[str]]) -> list[str]` "
            "where `graph[u]` lists nodes that depend on `u` (directed edges `u -> v`). Include any nodes "
            "that only appear in dependency lists, break ties deterministically in lexicographical order "
            "(smallest node name first using a min-heap), and raise `ValueError` if the graph contains a cycle. "
            "Also create `test_graph_utils.py`."
        ),
        expected_files=("graph_utils.py", "test_graph_utils.py"),
        golden_tests="""\
import pytest
from graph_utils import topological_sort


def test_topological_sort_deterministic():
    assert topological_sort({}) == []
    graph = {"b": ["d"], "a": ["c", "d"], "c": ["d"]}
    assert topological_sort(graph) == ["a", "b", "c", "d"]


def test_topological_sort_disconnected():
    graph = {"z": [], "m": ["a"], "b": []}
    assert topological_sort(graph) == ["b", "m", "a", "z"]


def test_topological_sort_cycle_raises():
    with pytest.raises(ValueError):
        topological_sort({"a": ["b"], "b": ["a"]})
    with pytest.raises(ValueError):
        topological_sort({"a": ["a"]})
""",
    ),
)


def get_eval_cases(
    names: Optional[Sequence[str]] = None,
    split: Optional[str] = None,
) -> List[EvalCase]:
    """Returns eval cases filtered by optional explicit names and/or split ('train' | 'validation')."""
    if names:
        by_name = {case.name: case for case in DEFAULT_EVAL_CASES}
        selected: List[EvalCase] = []
        for name in names:
            if name not in by_name:
                valid = ", ".join(sorted(by_name))
                raise ValueError(f"Unknown eval case {name!r}. Valid cases: {valid}")
            selected.append(by_name[name])
        return selected

    if split is None or split == "all":
        return list(DEFAULT_EVAL_CASES)
    normalized = "validation" if split == "val" else split
    if normalized not in {"train", "validation"}:
        raise ValueError(f"Unknown split {split!r}. Expected 'all', 'train', or 'validation'.")
    return [case for case in DEFAULT_EVAL_CASES if case.split == normalized]


def get_train_val_cases(
    train_names: Optional[Sequence[str]] = None,
    val_names: Optional[Sequence[str]] = None,
) -> Tuple[List[EvalCase], List[EvalCase]]:
    """Returns non-overlapping `(train_cases, val_cases)` lists for hill climbing."""
    train = get_eval_cases(names=train_names, split="train" if not train_names else None)
    val = get_eval_cases(names=val_names, split="validation" if not val_names else None)
    overlap = {c.name for c in train} & {c.name for c in val}
    if overlap:
        raise ValueError(
            f"Train and validation splits must be disjoint; overlapping cases: {sorted(overlap)}"
        )
    return train, val
