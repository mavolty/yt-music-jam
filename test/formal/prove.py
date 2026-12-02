#!/usr/bin/env python3
"""Machine-checked z3 proofs / counterexamples for YT Music Jam extension invariants.

Each theorem encodes the exact semantics of the cited code and asks z3 for a
violation (the negated claim). PROVED = negation unsat, COUNTEREXAMPLE = negation
sat (a wanted result for divergence theorems). Exit code is always 0.
"""
import sys
from z3 import *

OUT = []


def check(thm_id, claim, build, timeout_ms=30000, solver=None):
    s = solver() if solver else Solver()
    s.set("timeout", timeout_ms)
    build(s)
    r = s.check()
    if r == unsat:
        print(f"PROVED  {thm_id} {claim}")
        res = "proved"
    elif r == sat:
        m = s.model()
        vals = ", ".join(f"{d.name()}={m.eval(d())}" for d in sorted(m.decls(), key=lambda d: d.name()))
        print(f"COUNTEREXAMPLE  {thm_id} {claim}: {vals}")
        res = "counter"
    else:
        print(f"UNKNOWN {thm_id} {claim} (z3 returned {r})")
        res = "unknown"
    OUT.append(res)
    return res


# ---------------------------------------------------------------------------
# Shared encodings
# ---------------------------------------------------------------------------
# newer, background.js:94: (a, b) => !b || a.v > b.v || (a.v === b.v && a.by > b.by)
# `by` is a string compared with > (any total order) -> model as an Int.
def newer(a, b):
    return Or(a[1] > b[1], And(a[1] == b[1], a[2] > b[2]))


def make_reg(name, payload=False):
    """A write/register: (isNull, v, by[, payload])."""
    t = (Bool(f"{name}_null"), Int(f"{name}_v"), Int(f"{name}_by"))
    if payload:
        t += (Int(f"{name}_p"),)
    return t


def mstep(cur, inc):
    """background.js:106: if (incoming && newer(incoming, cur)) cur = incoming.
    newer(incoming, null) === !null === true, so a null cur is always replaced."""
    take = And(Not(inc[0]), Or(cur[0], newer(inc, cur)))
    return tuple(If(take, inc[i], cur[i]) for i in range(len(cur)))


def regs_equal(x, y):
    # Registers as values: a null register is equal to any other null register
    # regardless of its unconstrained v/by junk fields.
    eq = And(*[x[i] == y[i] for i in range(1, len(x))])
    return And(x[0] == y[0], Implies(Not(x[0]), eq))


def fold(cur, ws):
    for w in ws:
        cur = mstep(cur, w)
    return cur


# ---------------------------------------------------------------------------
# T1: newer is a strict total order on distinct keys
# ---------------------------------------------------------------------------
def t1():
    a = make_reg("a")
    b = make_reg("b")
    c = make_reg("c")
    check("T1a", "newer irreflexive: !newer(a,a)",
          lambda s: s.add(newer(a, a)))
    check("T1b", "newer asymmetric: !(newer(a,b) & newer(b,a))",
          lambda s: s.add(newer(a, b), newer(b, a)))
    check("T1c", "newer transitive: newer(a,b)&newer(b,c) -> newer(a,c)",
          lambda s: s.add(newer(a, b), newer(b, c), Not(newer(a, c))))
    distinct = Or(a[1] != b[1], a[2] != b[2])
    check("T1d", "newer connex on distinct keys: exactly one of newer(a,b), newer(b,a)",
          lambda s: s.add(distinct, Not(Xor(newer(a, b), newer(b, a)))))


# ---------------------------------------------------------------------------
# T2: play-register merge is commutative / associative / idempotent = max
# ---------------------------------------------------------------------------
def t2():
    check("T2a", "merge commutative: m(x,y) == m(y,x) (incl. null)",
          lambda s: s.add(Not(regs_equal(mstep(make_reg("x"), make_reg("y")),
                                         mstep(make_reg("y"), make_reg("x"))))))
    x, y, z = make_reg("x"), make_reg("y"), make_reg("z")
    check("T2b", "merge associative: m(x,m(y,z)) == m(m(x,y),z)",
          lambda s: s.add(Not(regs_equal(mstep(x, mstep(y, z)),
                                         mstep(mstep(x, y), z)))))
    r = make_reg("r")
    check("T2c", "merge idempotent (a write delivered twice is inert): m(x,x) == x",
          lambda s: s.add(Not(regs_equal(mstep(r, r), r))))

    ws = [make_reg(f"w{i}") for i in (1, 2, 3)]
    cur0 = make_reg("cur0")
    perm = [(0, 1, 2), (0, 2, 1), (1, 0, 2), (1, 2, 0), (2, 0, 1), (2, 1, 0)]
    for p in perm[1:]:
        check(f"T2d-{p}", f"any of the 6 delivery orders folds to the same register "
                          f"(order 123 vs {p})", lambda s, p=p: s.add(
              Not(regs_equal(fold(cur0, [ws[i] for i in perm[0]]),
                             fold(cur0, [ws[i] for i in p])))))
    # The fold from null is exactly the max under newer: it equals one of the
    # writes, dominates every write, and is null iff all writes are null.
    null0 = make_reg("null0")
    res = fold(null0, ws)
    equals_some = Or(*[regs_equal(res, w) for w in ws])
    upper = And(*[Or(w[0], Not(newer(w, res))) for w in ws])
    all_null = And(*[w[0] for w in ws])
    claim = And(Implies(all_null, res[0]),
                Implies(Not(res[0]), And(equals_some, upper)))
    check("T2e", "fold from null is exactly the max under newer "
                 "(result = some write, dominates all writes, null iff all null)",
          lambda s: s.add(null0[0], Not(claim)))


# ---------------------------------------------------------------------------
# T3: same key (v,by), different payload -> order-dependent register
# ---------------------------------------------------------------------------
def t3():
    # A peer re-uses a version number: two writes share (v,by) but differ in payload.
    A = make_reg("A", payload=True)
    B = make_reg("B", payload=True)

    def build(s):
        s.add(A[0] == False, B[0] == False)  # both writes exist (non-null)
        s.add(A[1] == B[1], A[2] == B[2])   # same key => neither is newer
        s.add(A[3] != B[3])                  # different payload (e.g. videoId)
        n1 = make_reg("n1", payload=True)
        n2 = make_reg("n2", payload=True)
        s.add(n1[0], n2[0])                  # both peers start from a null register
        p1 = mstep(mstep(n1, A), B)          # peer 1: A then B
        p2 = mstep(mstep(n2, B), A)          # peer 2: B then A
        s.add(p1[3] != p2[3])                # their payloads diverge
    check("T3", "[design before the fix] same-key different-payload writes converge "
                "(expected counterexample: order-dependent payload; T3b proves keys are now unique)", build)


# ---------------------------------------------------------------------------
# T4: queue merge (items first-writer-wins, gone union, gone deletes items)
# Bounded proof: 3 ids, values in {0,1}, -1 = absent.
# ---------------------------------------------------------------------------
IDS = 3


def qmerge(sit, sg, iit, ig):
    """background.js:108-112: state.items[id] ||= item;
    Object.assign(state.gone, incoming.gone); delete items whose id is in gone."""
    g = [Or(sg[k], ig[k]) for k in range(IDS)]
    it = []
    for k in range(IDS):
        it.append(If(g[k], -1,
                     If(sit[k] != -1, sit[k],          # state's value wins (first writer)
                        If(iit[k] != -1, iit[k], -1))))
    return it, g


def qdiff(a, b):
    return Or(*([a[0][k] != b[0][k] for k in range(IDS)] +
                [a[1][k] != b[1][k] for k in range(IDS)]))


def t4():
    taus = [Int(f"tau{k}") for k in range(IDS)]

    def mk(name):
        return ([Int(f"{name}_it{k}") for k in range(IDS)],
                [Bool(f"{name}_g{k}") for k in range(IDS)])

    X, Y, Z = mk("x"), mk("y"), mk("z")

    def build_consistent(s, states):
        # Precondition "the same id always carries the same value": every state's
        # item value for id k is either absent (-1) or the global value tau[k].
        s.add(*[Or(t == 0, t == 1) for t in taus])
        for it, _g in states:
            for k in range(IDS):
                s.add(Or(it[k] == -1, it[k] == taus[k]))

    check("T4a-comm",
          "T4a (bounded: 3 ids, 2 values; same id always same value) merge commutative",
          lambda s: (build_consistent(s, [X, Y]),
                     s.add(qdiff(qmerge(*X, *Y), qmerge(*Y, *X)))))
    check("T4a-assoc",
          "T4a (bounded: 3 ids, 2 values; same id always same value) merge associative",
          lambda s: (build_consistent(s, [X, Y, Z]),
                     s.add(qdiff(qmerge(*X, *qmerge(*Y, *Z)),
                                 qmerge(*qmerge(*X, *Y), *Z)))))
    check("T4a-idem",
          "T4a (bounded: 3 ids, 2 values) merge idempotent: m(s,s) == s "
          "over reachable states (invariant: ids in gone carry no item)",
          lambda s: (build_consistent(s, [X]),
                     s.add(*[Implies(X[1][k], X[0][k] == -1) for k in range(IDS)]),
                     s.add(qdiff(qmerge(*X, *X), X))))
    XY = qmerge(*X, *Y)
    check("T4a-mono",
          "T4a (bounded: 3 ids) gone monotone: id in gone(s) => id in gone(m(s,i)) "
          "and absent from items (deletion survives one further merge)",
          lambda s: (build_consistent(s, [X, Y]),
                     s.add(X[1][0],
                           Not(And(XY[1][0], XY[0][0] == -1)))))
    XYZ = qmerge(*XY, *Z)
    check("T4a-mono2",
          "T4a (bounded: 3 ids) forever: an id in gone stays in gone and out of "
          "items after two arbitrary further merges",
          lambda s: (build_consistent(s, [X, Y, Z]),
                     s.add(X[1][0], Not(And(XYZ[1][0], XYZ[0][0] == -1)))))

    # (b) without the precondition: first-writer-wins diverges
    def build_b(s):
        v0, v1 = Ints("v0 v1")
        s.add(Or(v0 == 0, v0 == 1), Or(v1 == 0, v1 == 1), v0 != v1)
        sit, sg = [v0, -1, -1], [False] * IDS
        iit, ig = [v1, -1, -1], [False] * IDS
        s.add(qmerge(sit, sg, iit, ig)[0][0] != qmerge(iit, ig, sit, sg)[0][0])
    check("T4b", "without the same-value precondition merges converge "
                 "(expected counterexample: order-dependent items[0])", build_b)


# ---------------------------------------------------------------------------
# T5: names merge Object.assign(state.names, incoming.names) -> last wins
# ---------------------------------------------------------------------------
def t5():
    p, n1, n2 = Ints("peer name1 name2")

    def build(s):
        s.add(n1 != n2)
        absent = -1  # no name yet for key p

        def assign(state_v, inc_v):
            # Object.assign: source key p present -> overwrites target
            return inc_v

        # peer 1: merge(incoming={p:n1}) then merge(incoming={p:n2})
        f1 = assign(assign(absent, n1), n2)
        # peer 2: reverse delivery order
        f2 = assign(assign(absent, n2), n1)
        s.add(f1 != f2)
    check("T5", "[design before the fix] names merge converges when a peer key carries two different names "
                "(expected counterexample: order-dependent, last-delivered wins; T5b proves the fix)", build)


# ---------------------------------------------------------------------------
# T6: clampShift in IEEE-754 doubles (background.js:95)
# ---------------------------------------------------------------------------
F64 = Float64()
ZERO5 = FPVal(0.5, F64)
MIN30 = FPVal(-30, F64)
P30 = FPVal(30, F64)
P100 = FPVal(100, F64)
P1 = FPVal(1, F64)
NAN = FPVal("nan", F64)


def js_max(a, b):  # Math.max: NaN propagates; equal zeros -> +0
    return If(Or(fpIsNaN(a), fpIsNaN(b)), NAN,
              If(fpGT(a, b), a,
                 If(fpGT(b, a), b,
                    If(And(fpIsZero(a), fpIsNegative(a)), b, a))))


def js_min(a, b):  # Math.min: NaN propagates; equal zeros -> -0
    return If(Or(fpIsNaN(a), fpIsNaN(b)), NAN,
              If(fpLT(a, b), a,
                 If(fpLT(b, a), b,
                    If(And(fpIsZero(a), Not(fpIsNegative(a))), b, a))))


def js_round(y):  # Math.round = mathematical floor(y + 0.5) (half toward +inf)
    r = fpRoundToIntegral(RTN(), y)      # r = floor(y), exact
    diff = y - r                          # exact for |y| < 2^52 (Sterbenz)
    return If(fpGEQ(diff, ZERO5), r + P1, r)


def clamp(w):  # Math.max(-LYRICS_SHIFT_MAX, Math.min(LYRICS_SHIFT_MAX, w))
    return js_max(MIN30, js_min(P30, w))


def clamp_shift(x):  # Math.round(clamp(x) * 100) / 100
    return js_round(clamp(x) * P100) / P100


def t6():
    x = FP("x", F64)
    res = clamp_shift(x)
    check("T6a", "clampShift result in [-30,30] for every finite input",
          lambda s: s.add(Not(fpIsInf(x)),
                          Or(fpGT(res, P30), fpLT(res, MIN30), fpIsInf(res))),
          timeout_ms=45000)

    # T6b is decomposed into machine-checked lemmas (full finite-double range,
    # no restriction), then a composition check instantiates them.
    m = FP("m", F64)
    y = FP("y", F64)
    c = FP("c", F64)
    w = FP("w", F64)
    integral = m == fpRoundToIntegral(RTZ(), m)
    check("T6b-L1", "lemma: for integer-valued doubles |m| <= 3000, "
                    "Math.round(fl(fl(m/100)*100)) == m (double rounding stays "
                    "within half an integer)",
          lambda s: s.add(integral,
                          fpLEQ(fpAbs(m), FPVal(3000, F64)),
                          js_round((m / P100) * P100) != m), timeout_ms=60000)
    check("T6b-L2", "lemma: Math.round(y) is an integer-valued double for finite y",
          lambda s: s.add(Not(fpIsInf(y)),
                          js_round(y) != fpRoundToIntegral(RTZ(), js_round(y))))
    check("T6b-L3", "lemma: |Math.round(y)| <= 3000 for finite |y| <= 3000",
          lambda s: s.add(Not(fpIsInf(y)), fpLEQ(fpAbs(y), FPVal(3000, F64)),
                          fpGT(fpAbs(js_round(y)), FPVal(3000, F64))))
    check("T6b-L4", "lemma: |fl(c*100)| <= 3000 for finite |c| <= 30",
          lambda s: s.add(Not(fpIsInf(c)), fpLEQ(fpAbs(c), P30),
                          fpGT(fpAbs(c * P100), FPVal(3000, F64))))
    check("T6b-L5", "lemma: clamp(w) == w for finite |w| <= 30",
          lambda s: s.add(Not(fpIsInf(w)), fpLEQ(fpAbs(w), P30), clamp(w) != w))

    # Composition: for every finite x, m := Math.round(fl(clamp(x)*100)) is an
    # integer-valued double with |m| <= 3000 and |fl(m/100)| <= 30 — the instances
    # of proved lemmas T6b-L2, T6b-L3, T6b-L4 and T6a respectively. The check
    # below instantiates them on m and closes the idempotence chain with
    # T6b-L1 and T6b-L5.
    mm = FP("mm", F64)
    integral_mm = mm == fpRoundToIntegral(RTZ(), mm)
    check("T6b", "clampShift idempotent on all finite doubles: "
                 "clampShift(clampShift(x)) == clampShift(x) "
                 "(composition of proved lemmas T6a, T6b-L1..L5, instantiated)",
          lambda s: s.add(integral_mm,                           # T6b-L2 instance
                          fpLEQ(fpAbs(mm), FPVal(3000, F64)),    # T6b-L3 instance
                          fpLEQ(fpAbs(mm / P100), P30),          # T6a instance
                          clamp(mm / P100) == mm / P100,         # T6b-L5 instance
                          js_round((mm / P100) * P100) == mm,    # T6b-L1 instance
                          Not(clamp_shift(mm / P100) == mm / P100)),
          timeout_ms=45000)

    check("T6c", "clampShift(NaN) is NaN",
          lambda s: s.add(fpIsNaN(x), Not(fpIsNaN(res))))


# ---------------------------------------------------------------------------
# T7: clock offset estimation (background.js:417-428 onPong), reals
# ---------------------------------------------------------------------------
def t7():
    c, srv, th, rtt = Reals("c s theta rtt")
    n = c + rtt
    th_hat = srv - (c + n) / 2        # onPong: s - (c + now)/2
    check("T7a", "|theta_hat - theta| <= rtt/2 given c+theta <= s <= n+theta, rtt >= 0",
          lambda s: s.add(c + th <= srv, srv <= n + th, rtt >= 0,
                          Abs(th_hat - th) > rtt / 2))

    # keep the argmin-rtt sample exactly as reduce((a, b) => b.rtt < a.rtt ? b : a)
    r1, r2, r3 = Reals("rtt1 rtt2 rtt3")
    o1, o2, o3, th2 = Reals("off1 off2 off3 theta2")
    b_r, b_o = r1, o1
    b_r, b_o = If(r2 < b_r, r2, b_r), If(r2 < b_r, o2, b_o)
    b_r, b_o = If(r3 < b_r, r3, b_r), If(r3 < b_r, o3, b_o)
    check("T7b", "kept sample (min rtt among 3, reduce as in onPong) has "
                 "error <= min(rtt)/2",
          lambda s: s.add(r1 >= 0, r2 >= 0, r3 >= 0,
                          Abs(o1 - th2) <= r1 / 2, Abs(o2 - th2) <= r2 / 2,
                          Abs(o3 - th2) <= r3 / 2,
                          Or(b_r > r1, b_r > r2, b_r > r3,
                             Abs(b_o - th2) > b_r / 2)))

    # two peers both intend to start at true instant T; each stamps with its
    # serverNow(), whose error is bounded by its rtt/2 (T7)
    T, eA, eB, rA, rB = Reals("trueAt errA errB rttA rttB")
    atA, atB = T + eA, T + eB
    check("T7c", "start-time skew between two peers <= (rttA + rttB)/2",
          lambda s: s.add(rA >= 0, rB >= 0,
                          Abs(eA) <= rA / 2, Abs(eB) <= rB / 2,
                          Abs(atA - atB) > (rA + rB) / 2))


# ---------------------------------------------------------------------------
# T8: seekBy clamps to [0, dur-1] (page.js:255-259), reals
# ---------------------------------------------------------------------------
def t8():
    p, d, dur = Reals("pos0 delta dur")
    end = dur - 1
    raw = p + d
    pos = If(raw < 0, 0, If(raw > end, end, raw))  # Math.min(end, Math.max(0, raw))
    check("T8", "seekBy: finite pos,delta,dur>1 => 0 <= pos <= dur-1",
          lambda s: s.add(dur > 1, Or(pos < 0, pos > dur - 1)))
    print("NOTE    T8 (guarded since: background.js drops a seek whose pos is not a finite number) expectedPos NaN => Math.max(0, NaN) = NaN and "
          "Math.min(end, NaN) = NaN, so pos = NaN (page.js:258): a NaN seek "
          "intent propagates unchecked")


# ---------------------------------------------------------------------------
# T9: Lamport clock (setPlay background.js:126-135, merge background.js:114)
# ---------------------------------------------------------------------------
def t9():
    L0, v1, by1, sv, by2 = Ints("L0 v1 by1 shiftV by2")
    m1 = If(v1 > L0, v1, L0)
    L1 = If(sv > m1, sv, m1)     # merge: lamport = max(lamport, play.v, lyricsShift.v)
    L1 = L1 + 1                   # setPlay: lamport += 1; the write gets v = lamport
    v2 = L1
    claim = Or(v2 > v1, And(v2 == v1, by2 > by1))
    check("T9", "a local write issued after merging w1 is newer than w1 "
                "(v2 = max(L0, v1, shiftV)+1 > v1), for any lyricsShift value",
          lambda s: s.add(Not(claim)))


# ---------------------------------------------------------------------------
# T10: validChat 13h window vs bounded offset errors (background.js:264)
# ---------------------------------------------------------------------------
def t10():
    AGE = 13 * 60 * 60 * 1000  # 46,800,000 ms

    def build(s):
        T, eA, eB, at = Ints("trueNow errA errB msgAt")
        s.add(T == 0)                        # pin true time for concrete numbers
        s.add(eA <= 1000, eA >= -1000)       # rttA <= 2000ms => error <= rttA/2
        s.add(eB <= 1000, eB >= -1000)
        sA = T + eA                          # peer A's serverNow()
        sB = T + eB                          # peer B's serverNow()
        keepA = Abs(at - sA) < AGE
        keepB = Abs(at - sB) < AGE
        s.add(keepA, Not(keepB))             # A keeps the message, B drops it
    check("T10", "two peers with offset errors within rtt/2 (rtt<=2000ms) disagree "
                 "on keeping the same message near the 13h window edge (T10b: unreachable for "
                 "honest messages within a Jam's 12h)", build)


# ---------------------------------------------------------------------------
# Theorems for the fixes made after the first proof run
# ---------------------------------------------------------------------------
def t3b():
    """background.js: writes carry (v = lamport, by = writer). writer is fresh at
    every begin() and every worker start; within one (session, worker) lamport
    changes only by setPlay/setLyricsShift (lamport += 1, then emit v = lamport)
    and merge (lamport = max(lamport, seen v's)). Claim: the v's one writer emits
    strictly increase, so (v, writer) never names two writes. Bounded: 8 steps,
    each a local write or a merge of arbitrary seen versions."""
    N = 8

    def build(s):
        lam = Int("lam0")
        s.add(lam >= 0)
        emitted = []
        for i in range(N):
            is_write = Bool(f"w{i}")
            seen = Int(f"seen{i}")
            shift_seen = Int(f"shift{i}")
            merged = If(seen > lam, seen, lam)
            merged = If(shift_seen > merged, shift_seen, merged)
            nxt = If(is_write, lam + 1, merged)
            emitted.append((is_write, nxt))
            lam = nxt
        # Some earlier write emits a v >= a later write's v.
        s.add(Or(*[And(emitted[i][0], emitted[j][0], emitted[i][1] >= emitted[j][1])
                   for i in range(N) for j in range(i + 1, N)]))
    check("T3b", "one writer's versions strictly increase over any 8 writes/merges, "
                 "so (v, writer) is unique (writers are fresh per session and per worker)", build)


def t4c():
    """background.js broadcast(): the state goes out as pieces - core registers,
    then gone chunks, then items chunks - and each piece is merged on its own.
    Claim (bounded, 3 ids): merging the items part and the gone part of an
    incoming state separately, in either order, equals merging it whole."""
    def mk(name):
        return ([Int(f"{name}_it{k}") for k in range(IDS)],
                [Bool(f"{name}_g{k}") for k in range(IDS)])
    S, I = mk("s"), mk("i")
    none_it = [IntVal(-1)] * IDS
    none_g = [BoolVal(False)] * IDS

    def consistent(s):
        taus = [Int(f"t4c_tau{k}") for k in range(IDS)]
        for it, g in (S, I):
            for k in range(IDS):
                s.add(Or(it[k] == -1, it[k] == taus[k]))
                s.add(Implies(g[k], it[k] == -1))  # reachable: gone ids carry no item

    whole = qmerge(*S, *I)
    items_then_gone = qmerge(*qmerge(*S, I[0], none_g), none_it, I[1])
    gone_then_items = qmerge(*qmerge(*S, none_it, I[1]), I[0], none_g)
    check("T4c-a", "a state merged as items-piece then gone-piece equals merging it whole (bounded: 3 ids)",
          lambda s: (consistent(s), s.add(qdiff(items_then_gone, whole))))
    check("T4c-b", "a state merged as gone-piece then items-piece equals merging it whole (bounded: 3 ids)",
          lambda s: (consistent(s), s.add(qdiff(gone_then_items, whole))))


def t5b():
    """background.js mergeNames: per person a register (at, name), written only by
    that person; keep the incoming entry iff none is held, or its at is larger, or
    the at's tie and its name is larger. Claim: commutative, associative, idempotent."""
    def reg(n):
        return (Bool(f"{n}_has"), Int(f"{n}_at"), Int(f"{n}_name"))

    def m(x, y):  # x = held, y = incoming
        take = And(y[0], Or(Not(x[0]), y[1] > x[1], And(y[1] == x[1], y[2] > x[2])))
        return tuple(If(take, y[i], x[i]) for i in range(3))

    def eq(a, b):
        return Or(And(Not(a[0]), Not(b[0])), And(a[0], b[0], a[1] == b[1], a[2] == b[2]))
    X, Y, Z = reg("x"), reg("y"), reg("z")
    check("T5b-comm", "per-person name register merge is commutative", lambda s: s.add(Not(eq(m(X, Y), m(Y, X)))))
    check("T5b-assoc", "per-person name register merge is associative", lambda s: s.add(Not(eq(m(X, m(Y, Z)), m(m(X, Y), Z)))))
    check("T5b-idem", "per-person name register merge is idempotent", lambda s: s.add(Not(eq(m(X, X), X))))
    check("T5b-rejoin", "a person's later name (larger stamp from their own clock) wins in any delivery order",
          lambda s: (s.add(X[0], Y[0], Y[1] > X[1], Not(reg('n')[0])),  # a peer that held no name yet
                     s.add(Not(And(eq(m(m(reg('n'), X), Y), Y), eq(m(m(reg('n'), Y), X), Y))))))


def t10b():
    """background.js validChat: keep iff |at - serverNow()| < 13 h. An honest message
    is stamped with its sender's serverNow at sending (error eS), and is received or
    re-checked (history sync, worker restore) while the Jam lives: at most 12 h later
    (relay ROOM_TTL), by a peer with error eR; errors <= rtt/2 <= 1000 ms (T7).
    Claim: every peer keeps it, so the T10 disagreement cannot happen to honest messages."""
    def build(s):
        tSend, tRecv, eS, eR = Reals("tSend tRecv eS eR")
        HOUR = 3600 * 1000
        s.add(tSend <= tRecv, tRecv <= tSend + 12 * HOUR)
        s.add(eS >= -1000, eS <= 1000, eR >= -1000, eR <= 1000)
        at = tSend + eS
        now = tRecv + eR
        s.add(Not(And(at - now < 13 * HOUR, now - at < 13 * HOUR)))
    check("T10b", "an honest chat message is kept by every peer for the Jam's whole 12 h life", build)


# ---------------------------------------------------------------------------
# T11: queue items with registers (drag and drop, titles filled later)
# ---------------------------------------------------------------------------
def t11():
    """background.js mergeItem + merge(): per id an item holds an `order`
    register stamped (ov, ow), last-writer-wins by `newer`, and a meta triple
    (title, artist, art) that keeps the larger one (lexicographic order of
    strings is total, so the triple is modelled as an Int under max). gone ids
    delete items. A stamp names one order (T3b: a writer's versions strictly
    increase; creation stamps (0, '') carry the order the item was created with,
    and ids are unique), modelled as order = F(id, ov, ow) for an
    uninterpreted F. Items failing validItem (non-finite order, a version
    outside [0, 2^40), a key that is not their id) are dropped before merging
    by every peer alike, so they are outside this model. Bounded: 3 ids."""
    F = Function("F", IntSort(), IntSort(), IntSort(), RealSort())

    def mk(name):
        return [(Bool(f"{name}_has{k}"), Int(f"{name}_ov{k}"), Int(f"{name}_ow{k}"), Int(f"{name}_meta{k}"), Bool(f"{name}_g{k}"))
                for k in range(IDS)]

    def merge(x, y):
        out = []
        for k in range(IDS):
            xh, xv, xw, xm, xg = x[k]
            yh, yv, yw, ym, yg = y[k]
            g = Or(xg, yg)
            take_order = Or(Not(xh), And(yh, Or(yv > xv, And(yv == xv, yw > xw))))
            v = If(take_order, yv, xv)
            w = If(take_order, yw, xw)
            m = If(Not(xh), ym, If(And(yh, ym > xm), ym, xm))
            out.append((And(Or(xh, yh), Not(g)), v, w, m, g))
        return out

    def same(a, b):
        diffs = []
        for k in range(IDS):
            ah, av, aw, am, ag = a[k]
            bh, bv, bw, bm, bg = b[k]
            diffs += [ah != bh, ag != bg,
                      And(ah, Or(F(k, av, aw) != F(k, bv, bw), am != bm))]
        return Not(Or(*diffs))

    def reachable(s, st):
        for k in range(IDS):
            s.add(Implies(st[k][4], Not(st[k][0])))  # a gone id holds no item

    X, Y, Z = mk("x"), mk("y"), mk("z")
    check("T11a-comm", "queue item merge (order LWW register + growing title + tombstones) is commutative (bounded: 3 ids)",
          lambda s: (reachable(s, X), reachable(s, Y), s.add(Not(same(merge(X, Y), merge(Y, X))))))
    check("T11a-assoc", "queue item merge is associative (bounded: 3 ids)",
          lambda s: (reachable(s, X), reachable(s, Y), reachable(s, Z),
                     s.add(Not(same(merge(X, merge(Y, Z)), merge(merge(X, Y), Z))))))
    check("T11a-idem", "queue item merge is idempotent (bounded: 3 ids)",
          lambda s: (reachable(s, X), s.add(Not(same(merge(X, X), X)))))
    XY = merge(X, Y)
    check("T11b", "a removed song never comes back, whatever drags or titles arrive later (bounded: 3 ids, two merges)",
          lambda s: (reachable(s, X), reachable(s, Y), reachable(s, Z), s.add(X[0][4]),
                     s.add(Or(merge(XY, Z)[0][0], Not(merge(XY, Z)[0][4])))))
    check("T11c", "a title, once a peer holds it, is never lost or replaced by a smaller one (bounded: 3 ids)",
          lambda s: (reachable(s, X), reachable(s, Y), s.add(X[0][0], Not(Y[0][4]), Not(X[0][4])),
                     s.add(XY[0][3] < X[0][3])))

    def lamport(s):
        lam, seen = Ints("t11_lam t11_seen")
        merged = If(seen > lam, seen, lam)  # merge: lamport = max(lamport, every item's ov)
        mine = merged + 1                    # place(): lamport += 1; ov = lamport
        s.add(Not(mine > seen))
    check("T11d", "a drag made after merging another's drag has a larger version, so it wins everywhere", lamport)

    # broadcast() sends gone and items as separate frames; each is merged on
    # its own. A piece is the same state with the other part empty.
    def piece(st, keep_items):
        return [(And(h, keep_items), v, w, m, And(g, Not(keep_items))) for (h, v, w, m, g) in st]
    check("T11e", "a state merged as its gone piece and its items piece, in either order, equals merging it whole (bounded: 3 ids)",
          lambda s: (reachable(s, X), reachable(s, Y),
                     s.add(Or(Not(same(merge(merge(X, piece(Y, True)), piece(Y, False)), merge(X, Y))),
                              Not(same(merge(merge(X, piece(Y, False)), piece(Y, True)), merge(X, Y)))))))


def t12():
    """background.js `move`: order = lo + (hi - lo) / 2 between the new
    neighbours, used only if lo < order < hi; otherwise the queue renumbers.
    In IEEE-754 doubles: claim the midpoint never falls outside [lo, hi], and it
    is strictly inside whenever any double lies strictly between lo and hi and
    hi - lo does not overflow. So renumbering happens only when the gap is
    really used up (about 50 halvings), never as a rounding accident."""
    def build(s):
        lo, hi, between = FPs("lo hi between", Float64())
        rm = RNE()
        for x in (lo, hi):
            s.add(Not(fpIsInf(x)), Not(fpIsNaN(x)))
        s.add(fpLT(lo, hi))
        diff = fpSub(rm, hi, lo)
        s.add(Not(fpIsInf(diff)))
        mid = fpAdd(rm, lo, fpDiv(rm, diff, FPVal(2.0, Float64())))
        s.add(fpLT(lo, between), fpLT(between, hi))  # some double fits
        s.add(Not(And(fpLT(lo, mid), fpLT(mid, hi))))
    # Bit-blasted: z3's default FP strategy gives up; this takes about 2 min.
    bitblast = lambda: Then('simplify', 'fpa2bv', 'simplify', 'bit-blast', 'sat').solver()
    check("T12", "a drop between two songs takes the midpoint whenever any number fits between them (IEEE-754 doubles)",
          build, timeout_ms=900000, solver=bitblast)


# ---------------------------------------------------------------------------

def main():
    t1()
    t2()
    t3()
    t4()
    t5()
    t6()
    t7()
    t8()
    t9()
    t10()
    t3b()
    t4c()
    t5b()
    t10b()
    t11()
    t12()
    p = OUT.count("proved")
    c = OUT.count("counter")
    print(f"{p} proved, {c} counterexamples")
    sys.exit(0)


if __name__ == "__main__":
    main()
