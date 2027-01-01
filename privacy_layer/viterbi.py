"""BIOES-constrained Viterbi decoding for the token-classification model (L3)."""


def bioes_viterbi(logits, id2label):
    """Constrained BIOES decoding (what the model cards recommend; calibration biases are all 0).
    Allowed: O->O/B/S, B-x->I-x/E-x, I-x->I-x/E-x, E/S->O/B/S. Start in O/B/S, end in O/E/S."""
    import numpy as np
    n = len(id2label)
    lp = logits - logits.max(-1, keepdims=True)
    lp = lp - np.log(np.exp(lp).sum(-1, keepdims=True))
    tag = [id2label[i].split("-", 1) if id2label[i] != "O" else ["O", ""] for i in range(n)]
    NEG = -1e9
    trans = np.full((n, n), NEG)
    for i, (pi, ti) in enumerate(tag):
        for j, (pj, tj) in enumerate(tag):
            if pi in ("O", "E", "S"):
                ok = pj in ("O", "B", "S")
            else:  # B or I
                ok = pj in ("I", "E") and tj == ti
            if ok:
                trans[i, j] = 0.0
    start = np.array([0.0 if t[0] in ("O", "B", "S") else NEG for t in tag])
    end = np.array([0.0 if t[0] in ("O", "E", "S") else NEG for t in tag])
    T = lp.shape[0]
    score = start + lp[0]
    back = np.zeros((T, n), dtype=np.int32)
    for t in range(1, T):
        cand = score[:, None] + trans
        back[t] = cand.argmax(0)
        score = cand.max(0) + lp[t]
    score = score + end
    path = [int(score.argmax())]
    for t in range(T - 1, 0, -1):
        path.append(int(back[t, path[-1]]))
    return path[::-1]
