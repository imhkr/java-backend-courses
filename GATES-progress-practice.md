# Progress sync and interview practice

- [x] H1 completed ticks and quiz answers survive a reload and a second browser (cleared localStorage)
  EVIDENCE: after localStorage.clear + reload: both ticks, 'Completed', quiz resumed at 3 / 10
- [x] H2 ticks already stored in a browser are uploaded, never dropped
  EVIDENCE: a tick seeded only in localStorage appeared in /api/progress after reload
- [x] H3 practice: pick scope, show question, reveal answer, rate; missed card returns; ratings saved with a due date
  EVIDENCE: queue 6 -> 7 after a miss; due in 10 min or 1 day; overdue card shown first; whole course gives 20
- [x] H4 same routes work on MongoDB and on local files; bad input rejected
  EVIDENCE: five bad inputs 400, extra fields dropped; Mongo upsert twice left one row with the second value
- [x] H5 the user's real database gets no test data left behind; existing chats untouched
  EVIDENCE: after cleanup progress rows 0, chats 1; browser tests used a local-file server on port 8010
- [x] H6 local Worker still passes smoke.mjs
  EVIDENCE: all checks passed (10)

Not covered: a second physical browser, the practice page against the Worker in a browser, phone-sized screens.
