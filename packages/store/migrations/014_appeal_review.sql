-- The appeal review: advice on the appealed decision from Thuli's second SERV graph, kept beside the outside check.
-- It is advice only. No statement that settles an appeal or changes an ask reads these columns (C17).
--
-- review_tries counts the calls made for one appeal. It is raised in the statement that hands the appeal out, before
-- the call, so a worker stopped mid-call has still counted it, and the CHECK is the backstop for the ceiling of two
-- calls per appeal (C66). review_retry_at keeps a second worker from making the second call while the first is out.
--
-- A review ends one of two ways: with advice (review_advice, review_reason and review_kind together), or with no
-- advice and review_note, a few fixed words saying why. Until then every review column but the two counters is null.
-- The texts are checked by the code before they are written; the length bounds here are the backstop (C13, C41).
ALTER TABLE appeals
  ADD COLUMN review_tries integer NOT NULL DEFAULT 0,
  ADD COLUMN review_retry_at timestamptz NULL,
  ADD COLUMN review_advice text NULL,
  ADD COLUMN review_reason text NULL,
  ADD COLUMN review_kind text NULL,
  ADD COLUMN review_second_action text NULL,
  ADD COLUMN review_reason_backed boolean NULL,
  ADD COLUMN review_gap text NULL,
  ADD COLUMN review_request_id text NULL,
  ADD COLUMN review_note text NULL,
  ADD COLUMN reviewed_at timestamptz NULL,
  ADD CONSTRAINT appeals_review_tries CHECK (review_tries BETWEEN 0 AND 2),
  ADD CONSTRAINT appeals_review_advice CHECK (review_advice IN ('reverse', 'uphold', 'unclear')),
  ADD CONSTRAINT appeals_review_reason CHECK (length(review_reason) BETWEEN 1 AND 280),
  ADD CONSTRAINT appeals_review_kind CHECK (review_kind IN ('fixed_by_code', 'judged', 'held_on_doubt', 'inconsistent')),
  ADD CONSTRAINT appeals_review_second_action CHECK (review_second_action IN ('full', 'partial', 'hold', 'exclude')),
  ADD CONSTRAINT appeals_review_gap CHECK (length(review_gap) BETWEEN 1 AND 280),
  ADD CONSTRAINT appeals_review_request_id CHECK (review_request_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
  ADD CONSTRAINT appeals_review_note CHECK (length(review_note) BETWEEN 1 AND 120),
  ADD CONSTRAINT appeals_review_whole CHECK (
    (review_advice IS NULL) = (review_reason IS NULL) AND (review_advice IS NULL) = (review_kind IS NULL)
  ),
  ADD CONSTRAINT appeals_review_parts CHECK (
    review_advice IS NOT NULL
    OR (review_second_action IS NULL AND review_reason_backed IS NULL AND review_gap IS NULL AND review_request_id IS NULL)
  ),
  ADD CONSTRAINT appeals_review_one_end CHECK (review_advice IS NULL OR review_note IS NULL),
  ADD CONSTRAINT appeals_review_ended CHECK ((review_advice IS NOT NULL OR review_note IS NOT NULL) = (reviewed_at IS NOT NULL)),
  ADD CONSTRAINT appeals_review_counted CHECK (review_advice IS NULL OR review_tries >= 1),
  ADD CONSTRAINT appeals_review_no_retry_once_ended CHECK (review_retry_at IS NULL OR reviewed_at IS NULL);

CREATE INDEX appeals_review_waiting ON appeals (filed_at) WHERE outcome = 'open' AND reviewed_at IS NULL;
