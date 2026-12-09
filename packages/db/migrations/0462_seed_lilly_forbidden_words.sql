-- agency-hub:rollback-compatible — rows in 0461's table, which the previous image (0461's) already reads; it writes no finding of them.
-- 0462_seed_lilly_forbidden_words.sql
--
-- The first model dictionary (0461 `model_forbidden_words`): the words the model's brand book says never to write on
-- her pages. Twelve words blocking — Fansly's ToS forbids incest «real, simulated, or implied» and «age-play or
-- suggestion of underage participants» — and three brand phrases as a warning. `step` is a hashtag prefix: it also
-- catches `#stepsister`, `#stepbro`. Idempotent: a word already live is left as it is; a model that is not there (a
-- fresh database) gets nothing. The owner edits the dictionary on «Настройки → Модели и страницы» from now on.

insert into model_forbidden_words (model_id, term, match_kind, severity, note)
select m.id, w.term, w.match_kind, w.severity, w.note
  from models m
 cross join (values
   ('teen', 'word', 'blocking', 'Fansly ToS: age-play'),
   ('young', 'word', 'blocking', 'Fansly ToS: age-play'),
   ('student', 'word', 'blocking', 'Fansly ToS: age-play'),
   ('step', 'hashtag_prefix', 'blocking', 'Fansly ToS: implied incest'),
   ('stepsis', 'word', 'blocking', 'Fansly ToS: implied incest'),
   ('stepsister', 'word', 'blocking', 'Fansly ToS: implied incest'),
   ('stepdaughter', 'word', 'blocking', 'Fansly ToS: implied incest'),
   ('babyface', 'word', 'blocking', 'Fansly ToS: age-play'),
   ('schoolgirl', 'word', 'blocking', 'Fansly ToS: age-play'),
   ('innocent', 'word', 'blocking', 'Fansly ToS: age-play'),
   ('daddy', 'word', 'blocking', 'Fansly ToS: implied incest'),
   ('daddysgirl', 'word', 'blocking', 'Fansly ToS: implied incest'),
   ('no team', 'word', 'warning', 'brand voice'),
   ('no manager', 'word', 'warning', 'brand voice'),
   ('no bots', 'word', 'warning', 'brand voice')
 ) as w(term, match_kind, severity, note)
 where lower(m.slug) in ('lilly', 'lily')
   and not m.is_test
on conflict (model_id, term, match_kind) where removed_at is null do nothing;
