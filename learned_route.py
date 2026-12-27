"""Small, auditable TF-IDF + linear SVM inference. No pickle or sklearn at runtime."""
from collections import Counter
from functools import lru_cache
import gzip
import json
import math
import unicodedata
from pathlib import Path


@lru_cache(maxsize=1)
def weights():
    path=Path(__file__).with_name("intent_weights.json.gz")
    if path.exists():
        return json.loads(gzip.decompress(path.read_bytes()))


def classify(prompt: str):
    return predict(prompt, weights(), 0.5)


def classify_role(prompt):
    # Optional for old installations. A role is never an access grant.
    return predict(prompt, (weights() or {}).get("roles"), 1.0)


def predict(prompt, model, minimum):
    if not model:
        return None
    text=" ".join(prompt.lower().split())[:1024]
    counts=Counter(text[i:i+n] for n in range(1,5) for i in range(len(text)-n+1))
    scores=[0.0]*len(model["classes"])
    norm=0.
    for gram,count in counts.items():
        row=model["features"].get(gram)
        if row:
            v=count*row[0]
            norm+=v*v
            for j,w in enumerate(row[1:]):
                scores[j]+=v*w
    if norm==0:
        return None
    ordered=sorted(((s/math.sqrt(norm)+b,c) for s,b,c in zip(scores,model["bias"],model["classes"])),reverse=True)
    gap=ordered[0][0]-ordered[1][0]
    if gap>=minimum and ordered[0][0]>-0.25:
        return ordered[0][1],f"linear SVM margin {gap:.2f}"
    return None

@lru_cache(maxsize=1)
def role_weights():
    """A missing or incompatible optional model leaves deterministic routing intact."""
    try:
        data = json.loads(gzip.decompress(Path(__file__).with_name("route_roles.json.gz").read_bytes()))
        if (data.get("app") == "sg" and data.get("format") == 1
                and sorted(data["labels"]) == ["build", "ideas", "review", "small"]
                and len(data["b"]) == 4 and data["n"] in (2, 3, 4, 5)
                and data.get("features")):
            return data
    except (OSError, EOFError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return None


def role_prediction(prompt):
    """Use only task text. Margins are classifier scores, not probabilities."""
    if not prompt or len(prompt) > 2048:
        return None
    text = " ".join(unicodedata.normalize("NFKC", prompt).lower().split())
    if not text or len(text) > 1024:
        return None
    model = role_weights()
    if not model:
        return None
    counts = Counter(text[i:i+n] for n in range(1, model["n"] + 1) for i in range(len(text)-n+1))
    scores = [0.0] * len(model["labels"])
    norm = 0.0
    for gram, count in counts.items():
        row = model["features"].get(gram)
        if row:
            amount = row[0] * (1 if model["binary"] else count)
            norm += amount*amount
            for i, weight in enumerate(row[1:]):
                scores[i] += amount*weight
    if not norm:
        return None
    scale = math.sqrt(norm)
    order = sorted(((s/scale + b, label) for s, b, label in
                    zip(scores, model["b"], model["labels"])), reverse=True)
    gap = order[0][0] - order[1][0]
    return dict(label=order[0][1], score=order[0][0], margin=gap,
                usable=gap >= .18 and order[0][0] > -.36)
