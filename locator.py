"""Bounded, read-only source retrieval. Keep the benchmark and /locate on the same ranker."""
import math
import os
import re
from collections import Counter, defaultdict
from heapq import nlargest
from pathlib import Path


def words(s):
    return re.findall(r'[a-z0-9_]+', s.lower())


def production(path):
    return path.endswith('.py') and not re.search(
        r'(^|/)(tests?|testing|docs?|examples|migrations|benchmarks|test_[^/]*)(/|$)', path)


class Index:
    def __init__(self, docs):
        postings = defaultdict(list)
        lengths = {}
        for key, tokens in docs:
            lengths[key] = len(tokens)
            for term, tf in Counter(tokens).items():
                postings[term].append((key, tf))
        n = len(lengths)
        avg = sum(lengths.values()) / max(n, 1) or 1
        self.tbl = {}
        for term, matches in postings.items():
            idf = math.log(1 + (n - len(matches) + .5) / (len(matches) + .5))
            self.tbl[term] = [
                (key, idf * 2.2 * tf / (tf + 1.2 * (.25 + .75 * lengths[key] / avg)))
                for key, tf in matches
            ]

    def rank(self, tokens, boost=()):
        scores = defaultdict(float)
        for term in dict.fromkeys(tokens):
            for key, value in self.tbl.get(term, ()):
                scores[key] += value
        for key, value in boost:
            scores[key] += value
        return nlargest(10, scores, key=scores.get)


class SourceIndex:
    def __init__(self, sources):
        self.symbols = defaultdict(set)
        self.paths = set()

        def docs():
            for path, text in sources:
                self.paths.add(path)
                for name in re.findall(r'\b(?:def|class)\s+(\w+)', text) + [Path(path).stem]:
                    self.symbols[name.lower()].add(path)
                yield path, words(text)
        self.index = Index(docs())

    def locate(self, query):
        names = re.findall(r'\b(?:[A-Z]\w*[A-Z]\w*|\w+(?=\.py)|\w+_\w+|\w+(?=\()|(?<=[\x60\'])\w+(?=[\x60\']))', query)
        bonus = Counter()
        for name in sorted(set(names)):
            matches = self.symbols.get(name.lower(), ())
            for path in sorted(matches):
                bonus[path] += 40 / math.sqrt(len(matches))
        return self.index.rank(words(query), bonus.items())


def locate(workspace, query, limit=12_000_000):
    root = Path(workspace).resolve()
    clipped = False

    def files():
        nonlocal clipped
        size = 0
        for base, dirs, names in os.walk(root):
            dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in
                             {'dist', 'node_modules', 'venv', '__pycache__', 'build'} and
                             not (Path(base) / d).is_symlink() and
                             not getattr(Path(base) / d, 'is_junction', lambda: False)())
            for name in sorted(names):
                path = Path(base) / name
                rel = path.relative_to(root).as_posix()
                if name.startswith('.') or not production(rel):
                    continue
                try:
                    if path.is_symlink() or not path.resolve().is_relative_to(root) or not path.is_file():
                        continue
                    n = path.stat().st_size
                    if n > 1_000_000 or size + n > limit:
                        clipped = True
                        continue
                    size += n
                    yield rel, path.read_text(encoding='utf8', errors='replace')
                except (ValueError, OSError):
                    continue

    if not words(query):
        return '请提供 Python 函数名、类名、文件名或英文关键词。'
    ranker = SourceIndex(files())
    result = ranker.locate(query[:4000])
    note = ' · 已跳过超出读取上限的文件' if clipped else ''
    return f'检索了 {len(ranker.paths)} 个 Python 源文件{note}\n' + ('\n'.join(result) or '没有匹配的文件')
