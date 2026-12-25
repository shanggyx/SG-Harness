"""Small, auditable TF-IDF + linear SVM inference. No pickle or sklearn at runtime."""
from collections import Counter
from functools import lru_cache
import gzip
import json
import math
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
