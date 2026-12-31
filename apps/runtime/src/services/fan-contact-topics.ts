import type { ContactSignal, ContactSource, ContactTopic } from "@agency_hub_core/shared";
import { delicate } from "./fan-contact-context.ts";
import { excerpt, following, interruption, isQuestion, normalize, terms, type Conversation, type Line } from "./fan-contact-conversation.ts";
import { contactPatterns as patterns } from "./fan-pulse-context.ts";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";

// A match nominates a subject. It still needs a personal statement in the same clause,
// or a concrete answer to a nearby question about that subject.
const subjects: [ContactTopic, RegExp][] = [
  ["pet", /\b(?:dogs?|pupp(?:y|ies)|cats?|kittens?|pets?|parrots?|hound|pup|rabbits?|terrier|labrador|husky|corgi|retriever)\b|(?<!\p{L})(?:кот(?:а|ик|[её]нок|ы)?|кошк\p{L}+|собак\p{L}+|п[её]с)(?!\p{L})/iu],
  ["language", /\b(?:speak|learn|study|understand|know|studying|teach|read|write|learning) (?:some |little |a little |lots of |a bit of )?(?:english|russian|french|spanish|japanese|chinese|german|italian|portuguese|korean|polish)|\blanguages?\b|(?:учу|говорю|изучаю) (?:язык|по-|английск|русск|немецк|испанск|японск)/iu],
  ["games", /\b(?:video ?games?|games?|gaming|mmo\w*|gamer|xbox|playstation|ps\d|nintendo|console|boardgames?|gameplay|gaming pc|rpg)\b|игров\p{L}*|прохожу игру|гейм\p{L}+/iu],
  ["sport", /\b(?:sports?|bike|bicycle|cycling|bjj|skating|swimming|marathon|hiking|snowboard\w*|skiing|workouts?|gym|bench ?press|leg day|baseball|basketball|football|rugby|soccer|hockey|chess|golf\w*|badminton|boxing|tennis|squash|surfing|yoga|climbing|running club)\b|трениров\p{L}*|спорт\p{L}*|футбол|хоккей|шахмат|волейбол|баскетбол|плавани/iu],
  ["books", /\b(?:books?|movies?|tv shows?|series|netflix|films?|cinema|novels?|genres?|seasons? \d+|sci-?fi|comed(?:y|ies)|documentar(?:y|ies)|thrillers?|horror|cartoons?|anime|manga)\b|сериал\p{L}*|книг\p{L}*|фильм\p{L}*|люблю читать|фантастик\p{L}*/iu],
  ["music", /\b(?:guitar|piano|drums?|drummer|drumming|saxophone|bass|violin|concerts?|songs?|music|bands?|musician|playlist|albums?|singer|musical|melody|ukulele|harmonica|karaoke)\b|гитар\p{L}*|музык\p{L}*|концерт\p{L}*|песн\p{L}*|пианино/iu],
  ["project", /\b(?:projects?|renovating|renovation|workshop|moving house|moved in|new place|remodel\w*)\b|проект\p{L}*|ремонт\p{L}*|переез\p{L}*/iu],
  ["hobby", /\b(?:hobby|hobbies|comics|crafts?|comic books?|board games?|painting|photograph(?:y|er)|draw(?:ing)?|paint(?:ing|er)?|artist|danc(?:e|ing)|woodwork\w*|pottery|crochet\w*|knit(?:ting)?|collecting|quilting|embroidery|model kits?|astronomy|miniatures?)\b|фотографи\p{L}*|хобби|коллекц\p{L}*|конструктор|пазл\p{L}*|акварел\p{L}*|рисовани\p{L}*|рисую/iu],
  ["work", /\b(?:work(?:ing)? (?:as|for a|in)|my (?:new )?job|new career|own (?:business|company)|clerk|college|university|semester|school year|exam(?:s)?|doctorate|internship|engineer\w*|developer|marketing|chef|server|electrician|technician|teacher|coach|volunteer\w*|farmer|firefighter|construction|warehouse|student)\b|студент\p{L}*|уч[её]б\p{L}*|работаю (?:в |на |с |\p{L}{3,})|экзамен/iu],
  ["nature", /\b(?:house ?plants?|flowers?|garden\w*|orchids?|fruit trees|succulents?|mountains|orchard|nature|camping)\b|в саду|цветы|растени\p{L}+/iu],
  ["friends", /\b(?:family (?:reunion|tradition|dinners?|lunch|plans?|get ?together)|visit(?:ing)? (?:my |the )?(?:family|parents)|going (?:back )?home for|wedding|got married|get together with|our tradition|with my family|we celebrated)\b|с друзьями|с семь[её]й/iu],
  ["travel", /\b(?:trip|road trip|flight|travell?\w*|abroad|airport|hometown|vacations?|roadtrip|camping|arriv(?:ed|ing) in)\b|поездк\p{L}*|отпуск\p{L}*|прилета\p{L}*|путешеств\p{L}*|поеду в |вернулс\p{L}+ из|улетаю в/iu],
  ["food", /\b(?:recipes?|dishes|cooking|cook|baking|bake|baked|homemade|bread|coffee|tea|pizza|sushi|steaks?|dessert|burgers?|rice|pasta|cakes?|cheese|wines?|omelettes?|pancakes?|seafood)\b|готовлю|торт\p{L}*|рецепт\p{L}*|пицц\p{L}*|кофе|пельмен\p{L}*/iu],
];

const excluded = /https?:\/\/|[$€£]|\b(?:tips?|tipp\w*|paid|payments?|pay(?:ing)?|prices?|purchas\w*|money|financ\w*|payday|discount|unlock\w*|sales?|customs?|contribut\w*|donat\w*|fundrais\w*|funding|pledg\w*|bought|nsfw|nude\w*|porn\w*|pussy|dick|sex\w*|boobs?|titt\w*|incest|asshole|tits?|breasts?|cum\w*|jerk\w*|strap(?:on)?|naughty|slept with you|naked|videos?(?! games?)|photos? of you|paywall|fuck\w*|masturbat\w*|mistress|good boy|onlyfans|fansly|fetish|costs?|expensive|savings|meds|medications?|prescriptions?|dosage|weight loss|(?:losing|lost|gained|lose) (?:\d+ (?:kg|pounds?|lbs?)|weight)|hospital|violence|died|passed away|funeral|cancer|abuse|suicide|lingerie|intimate|erotic|medical (?:exam|appointment|test)|insurance (?:claim|policy)|pregnan\w*|pain|loss|war|illness|grief|seizure|treatment|operation|emergency|weight|diet|new meds|started (?:to use|taking) \w+.{0,60}(?:change in my life|side effects))\b|купить|оплат|платить|сбор средств|взнос|донат|больниц|умер|похорон|контент|порн|интим|секс|обнаж/iu;
const notOwn = /\b(?:no|never|not|don'?t|didn'?t|can'?t|couldn'?t|won'?t|you|yours|your|her|his|she|he|their|they|if|would|maybe|perhaps|one day|someday|u|ur|ure|youre|we can|i (?:can|could) travel|with me|my friend|my (?:sister|brother|neighbor|teacher)'s|i wish|i was going to say|patience for|game[ -]chang\w*|mind games|waiting game|our little game|playing games with|my game|series of|pet project|cat scans?|cat eyes|puppy eyes|your mountains|mountain man|hotel room|real life|meet up|roleplay|together one day|good (?:puppy|girl|boy))\b|(?<!\p{L})(?:ты|тво\p{L}*|не|нет|она|он|вы|если|может быть|встретимся|увидимся)(?!\p{L})/iu;
const animal = /\b(?:like (?:a |my )?(?:dog|cat|puppy|kitten)|my (?:little |sweet )?(?:kitten|puppy|pup|pet)|i am (?:an? )?(?:cat|dog|pet)|little pet|pet name|pet me|missing|miss|had to leave|quarantine|put down|kitty|babe|baby|darling|cutie)\b|киска|моя кошечка|котёнок мой/iu;
const owned = /\b(?:my|our|i (?:have|got|adopted)|i'?ve got|i own|with the) (?:[\w-]{1,14} ){0,2}(?:dogs?|cats?|kittens?|pupp(?:y|ies)|pets?|parrots?|terrier|retriever|husky|pup|corgi|plants?|garden|house ?plants?|orchids?|projects?|workshop|collection)\b|(?:у меня|мой|моя|мо[её]|наша?) (?:есть )?(?:кот|собак|кошк|п[её]с|проект|коллекци)/iu;
const career = /\bi(?:'?m| am| have been| was| usually| do| also| actually| just| will| used to| currently| now| still| really| primarily| mostly| originally| professionally| have to){0,4} (?:an? |work(?:ing)? (?:as|for|in|with|at)|studying|doing (?:a|my)|in |(?:in my|on my) |volunteer\w*|teach|study|run|manage)|\bmy (?:own |final |first |new )?(?:job|exam|business|company|career|semester)\b|работаю |я студент|учусь|сдаю экзамен/iu;
const activity = /\b(?:i|we)(?:'m|m| am|'ve| have| have been| was| were|'re| are| just| also| still| really| recently| actually| usually| currently| do| did| always| only| started| will| like to| love to| used to| can| often| normally| want to| mostly| decided to| try to| prefer to| plan to){0,4} (?:play(?:ing)?|read(?:ing)?|listen(?:ing)? to|watch(?:ing)?|enjoy|love|like|speak|learn\w*|stud\w+|visit\w*|travell?\w*|go(?:ing)?|went|fly\w*|arriv\w*|flew|mov\w+|cook\w*|bake\w*|make|making|teach|train\w*|paint\w*|did|built|collect\w*|work\w*|wrote|finished|completed|started|bought|do|recommend|prefer|follow|use|grow|have|got|had|celebrat\w*|run|take|spend|practice|ride|look\w* forward)\b|\bmy (?:first |new |own )?(?:favourite|favorite|collection|workout|hobbies|passion|trip|flight|project|art|hobby|house|family|team|business|career)|(?<!\p{L})(?:люблю|занимаюсь|играю|читаю|смотрю|слушаю|готовлю|изучаю|говорю|еду в|уезжаю|поеду|прилетаю|улетаю|переезжаю|рисую|собираю|увлекаюсь|выращиваю|я работаю|ходил|я хожу|учусь|пишу|тренируюсь|я был в|мой любимый)/iu;

const place = /\b(?:I(?:'m| am| was| live| arrived| stayed| grew up| am staying) in|I (?:travelled|traveled|moved|went|flew) to|[Mm]y trip to) [A-Z][\p{L}-]{2,}/u;
const title = /(?:\b(?:watching|read(?:ing)?|listening to|playing)|играю|смотрю|слушаю) (?:the |The )?[A-ZА-ЯЁ][\p{L}\d'-]{2,}/u;
const specific = /\b(?:usually|passion|first time|years?|started|classes|learn\w*|collect\w*|coach|my own|working on|studying|my (?:hobby|project|club|art|team|favo(?:u)?rite|passion)|worked on|i (?:built|make|play|am into|love|enjoy|like)|i'?m into|student|project|volunteer\w*|website)\b|рецепт|лет уже|давно|занимаюсь|люблю|увлекаюсь/iu;
const oneOff = /\b(?:yesterday|tomorrow|one day|tonight|bed|today|sleep|last night|last week|someday|just woke|this morning|last weekend|work week|right now|then i|have to leave|maybe|meet|birthday was|christmas eve|new year'?s)\b|сегодня|завтра|устал|собираюсь спать|на той неделе/iu;
const questionWork = /\b(?:what (?:kind of |type of )?(?:work|job)|what (?:do you do|are you doing) for (?:work|a living)|what (?:do you|are you) (?:study|studying)|what do you work|where do you work)\b|кем работаешь|чем (?:ты )?занимаешься по жизни/iu;
const questionHobby = /\b(?:what (?:do you (?:do (?:for fun|in your (?:spare|free) time)|like doing)|are your hobbies)|what (?:kind of|sort of|other) hobbies)\b|чем (?:ты )?увлекаешься|какие (?:у тебя )?хобби/iu;
const short = /\b(?:hey|hope|glad|haha|lol|hi|hello|happy|good (?:morning|evening)|thanks|cool|ain't|of course|that's|anyway|fine|yes|okay|nothing|sorry|sure|idk|nothing much|rest|pretty|same|sleep)\b/iu;

// Casual mentions in a compliment, an invitation or a hypothetical scene
// are particularly prone to being mistaken for the fan's own activities.
const notActivity = /\b(?:well done on|trying to make|(?:i|we) (?:want|wanted|would love) to .{1,35}together|cooking together|(?:workout|yoga|gym|sports?) (?:clothes|wear|outfit\w*|body|girls?|guys?|leggings|pants?|shirts?|shorts?)|worn for (?:the )?gym|(?:drawing|painting|cooking|gaming|hiking|music) sounds? (?:like|fun|interesting|nice)|have fun (?:at|in|with|on)|sucker for|without paint|project manager|private lessons?|volunteer for (?:that|this|next time)|used to be (?:an? )?student|when i (?:was |used to |stud\w+ )?(?:in |at )?(?:college|school)|series of|christmas vacation|my (?:own|little) pet project)\b/iu;
const sportMatch = /\b(?:game|match) (?:of )?(?:football|soccer|tennis|golf|baseball|basketball)|\b(?:football|soccer|tennis|golf|baseball|basketball|hockey) (?:game|match)\b/iu;
const exam = /\b(?:i(?:'ve got| have| have got| had| take| finished| passed| am taking) (?:an? |the |my )?(?:\w{1,15} )?exams?|my (?:final )?exams? (?:is|are|was|starts?))\b|у меня (?:завтра |сегодня )?экзамен/iu;

// Remember the next age boundary while scoring. Only the displayed choices need a timer.
type Age = { at: number; now: number; next: number };
function before(age: Age, until: number) {
  if (age.now >= until) return false;
  age.next = Math.min(age.next, until);
  return true;
}
const olderThan = (age: Age, days: number) => !before(age, age.at + days * DAY + 1);
const youngerThan = (age: Age, days: number) => before(age, age.at + days * DAY);

type Picked = { age: Age; line: Line; source: ContactSource; score: number; subject?: RegExp | undefined };
function scoreClause(l: Line, words: string, context: Line | undefined, age: Age, depth: number, sensitivePet: boolean): Picked | undefined {
  if (words.length < 6 || notActivity.test(l.words) || notOwn.test(words) || /[?？]/u.test(words)) return;
  const named = title.test(words);
  const city = place.test(words);
  const own = owned.exec(words);
  const job = career.exec(words);
  const verb = activity.exec(words);
  const detail = specific.test(words);
  const q = context?.words ?? "";
  const replyTo = questionWork.test(q) ? "work" : questionHobby.test(q) ? "hobby" : null;
  let best: Picked | undefined;
  const take = (kind: ContactTopic, score: number, linked = false, subject?: RegExp) => {
    if (best && best.score >= score) return;
    best = { age, line: l, source: { ref: l.ref, kind, since: depth - 1, ...(linked && context && { context: context.ref }) }, score, subject };
  };
  // Thinking about an activity, or a reply about an unnamed object, is weak
  // evidence. A concrete activity elsewhere in the message can still win.
  if (/\b(?:i(?:'ve| have)? (?:thought (?:of|about)|joked about|imagined) \w+ing|i (?:do )?have (?:some |a few )?hobbies(?=[^\p{L}]*$))\b/iu.test(words)) return;
  if (l.reply && !context && /\b(?:(?:paint|draw|play|cook)(?:ing)?|rid(?:e|ing)|bak(?:e|ing)) (?:them|it|that|those)\b/iu.test(words) && !detail) return;
  if (/\bi(?:'m| am) (?:actually |really |a |an |big |huge |avid |casual |lifelong ){0,5}gamer\b/iu.test(words)) take("games", 9);
  if (city && !/\b(?:hotel|heaven|love|trouble|bed|meet|together)\b/iu.test(words)) take("travel", 7);
  if (/\b(?:my|our) (?:housemate|friend|partner|brother|sister|mother|father|dad|mom|neighbour|colleague|manager|barista)'?s? (?:partner |dog |cat )?(?:is|was|has|works?|likes?|loves?|plays?|wants?|got a new|starts?|started)\b/iu.test(words)) return;
  if (olderThan(age, 7) && /\b(?:this morning|last night|today)\b/iu.test(words) && /\bwatching\b/iu.test(words) && !detail && /\b(?:football|soccer|tennis|golf|baseball|basketball|hockey)\b/iu.test(words)) return;
  if (olderThan(age, 2) && /\b(?:sounds? like (?:breakfast|lunch|dinner)|for (?:breakfast|lunch|dinner) tonight)\b/iu.test(words)) return;
  if (olderThan(age, 2) && /\b(?:in (?:a few |a couple of |\d+ )?(?:hours?|minutes?)|this afternoon|late tonight|on my way to|this am)\b|через (?:час|пару часов)/iu.test(words) && !detail) return;
  if (!olderThan(age, 16) && exam.test(words)) take("work", 8);
  if (/\b(?:for a living|by trade|by profession)\b/iu.test(words) && /\bi (?:make|build|repair|paint|drive|teach|write|sell|design)\b/iu.test(words)) take("work", 12);
  if (named && verb && !/\b(?:football|soccer|tennis|golf|baseball|basketball|hockey)\b|листаю|профил|аккаунт|в ленте|рекомендаци|scrolling|profile|feed\b/iu.test(l.words)) take(/playing|играю/iu.test(words) ? "games" : /listening|слушаю/iu.test(words) ? "music" : "books", 11);
  for (const [kind, pattern] of subjects) {
    const term = pattern.exec(words);
    if (!term) continue;
    const linked = replyTo === kind || pattern.test(q);
    const possession = !!own && term.index >= own.index && term.index < own.index + own[0].length;
    const active = !!verb && term.index - (verb.index + verb[0].length) <= 72 && term.index >= verb.index - 12;
    const profession = kind === "work" && job && term.index - job.index < 50 && term.index >= job.index;
    if (!possession && !active && !profession && !(linked && !short.test(words))) continue;
    if (kind === "pet" && (sensitivePet || animal.test(l.words) || !possession && !linked)) continue;
    if (kind === "sport" && olderThan(age, 90) && !detail && /\b(?:ran|went|walked|drove|headed) to the gym\b/iu.test(words)) continue;
    if (kind === "work" && !profession && linked && !/\b(?:job|career|industry|employed|work|business|company|study|university)\b|работ|учусь/iu.test(words) && !replyTo) continue;
    if (kind === "work" && (!profession && !linked || olderThan(age, 28) && oneOff.test(words) && !detail)) continue;
    if (kind === "travel" && /\b(?:hotel|meet|together|your place|dream (?:holiday|trip))\b/iu.test(l.words)) continue;
    if (kind === "food" && !linked && !detail && !/\b(?:cook|cooking|bake|recipe|homemade|made|make|ingredients)\b|рецепт|готовлю (?:с|д)/iu.test(words)) continue;
    if (kind === "friends" && olderThan(age, 30) || olderThan(age, 75) && ["travel", "work", "food"].includes(kind) && !detail && !profession) continue;
    if (kind === "project" && /\b(?:previous|remember|used to|in school|years ago|old)\b/iu.test(words)) continue;
    if (kind === "language" && !/\b(?:speak|learn\w*|teach|know how to|i know|understand|write|talk)\b|изучаю|учу|говорю/iu.test(words)) continue;
    if (kind === "books" && /\b(?:under the desk|our (?:video|film)|that film of|read (?:my|our|it|this|that)|book (?:a|the|my) )\b/iu.test(words)) continue;
    if (kind === "games" && (sportMatch.test(words) || /^(?:play )?(?:video )?games?$|\b(?:play a game|game of|playing games with|my game|lost the game|little game|game[ -]chang)\b/iu.test(words))) continue;
    if (kind === "food" && !active && !/\b(?:my|i|me|we|favo(?:u)?rite|love|like)\b|готовлю|мой|люблю|рецепт/iu.test(words)) continue;
    if (kind === "project" && !possession && !active && words.split(" ").length < 6) continue;
    if (kind === "work" && /\b(?:feel|think|bet|make|can be) (?:like )?(?:a |an )?(?:great |good |excellent )?(?:teacher|student)\b/iu.test(words)) continue;
    const anchor = possession ? 8 : profession || active ? 5 : 3;
    take(kind, anchor + (linked ? 3 : 0) + (detail ? 2 : 0) + (["games", "music", "sport", "books", "hobby"].includes(kind) ? 1 : 0), linked, pattern);
  }
  if (!best && replyTo && !short.test(words) && words.length > 14 && words.split(" ").length >= 3 && !/\b(?:what|some|why|because|how|more|much|any)\b/iu.test(words)) {
    take(replyTo, 5, true);
  }
  if (!best || olderThan(age, 28) && oneOff.test(words) && !detail && !named) return;
  best.score += (youngerThan(age, 14) ? 2 : youngerThan(age, 56) ? 1 : !youngerThan(age, 90) ? -1 : 0) + (depth <= 12 ? 2 : depth < 28 ? 1 : depth > 110 ? -1 : 0);
  best.score += (words.length >= 24 && words.length < 200 ? 1 : 0) - (l.words.length > 230 ? 1 : 0);
  return best.score >= 6 ? best : undefined;
}

const generic = new Set(("having would could myself after before doing pretty amazing working playing play great favorite favourite right talking feeling today " +
  "getting little actually funny looking beautiful again thanks thank nice enjoy happy kinda sounds going another still heard evening morning better those " +
  "something things maybe watching other first together люблю всегда когда просто меня время этого потом свое вместе новый сегодня тоже сейчас думаю " +
  "sorry darling honey sweet sweetie thinking always being remember staying already anything never haha hahaha really want " +
  "hoping happening instead thing people weekend about tonight tomorrow think saying sometimes liked friend").split(" "));
function continuation(c: Conversation, pick: Picked) {
  const { line, source, subject } = pick;
  const fact = source.part ? excerpt(line).text.slice(...source.part) : line.words;
  const keys = new Set(terms(fact).filter((t) => !generic.has(t) && !/^(?:ha|he|lol|ах){2,}$/u.test(t)));
  const next = following(c, line);
  if (next) source.next = next.ref;
  const linked = c.lines.findLast((l) => {
    if (l.at <= line.at || l.side !== "us") return false;
    if (l.reply === line.ref) return true;
    const shared = [...new Set(terms(l.words).filter((term) => keys.has(term)))];
    return shared.length > 1 || shared.some((term) => subject?.test(term) || term.length >= 6 && (isQuestion(l) || l.at - line.at < DAY));
  });
  if (linked) source.discussed = linked.ref;
  const last = linked ?? next;
  const response = last && following(c, last);
  if (response) source.response = response.ref;
}

export function readTopics(c: Conversation, result: ContactSignal): number {
  const { lines, now } = c;
  const choices: Picked[] = [];
  const unsafe = new Set(result.nuances.map((s) => s.ref));
  const sensitivePet = lines.some((l) => l.side === "fan" && delicate(l.words) && /\b(?:dogs?|cats?|pets?|puppy|kittens?|vet)\b|собак|кошка|кот[аё]/iu.test(l.words));
  let depth = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (l.side !== "fan") continue;
    const age = { at: l.at, now, next: Infinity };
    if (olderThan(age, 175) || ++depth > 360) break;
    if (l.priced || unsafe.has(l.ref) || l.words.length < 8 || excluded.test(l.words) || delicate(l.words) ||
      patterns.withdrawn.test(l.words) || patterns.permission.test(l.words) || patterns.budget.test(l.words)) continue;
    const prev = lines[i - 1];
    const context = prev?.side === "us" && l.at - prev.at < 5 * HOUR && (!l.reply || l.reply === prev.ref) &&
      isQuestion(prev) && !excluded.test(prev.words) && !interruption(c, prev, l) ? prev : undefined;
    const text = excerpt(l).text;
    let choice: Picked | undefined;
    for (const part of text.split(/(?<=[.!?…;])\s+/u)) {
      const words = normalize(part);
      // A trailing aside should not erase a preceding statement with a specific title.
      const content = title.test(words) ? words.replace(/, (?:so )?(?:maybe|perhaps) .+$/iu, "") : words;
      const current = scoreClause(l, content, context, age, depth, sensitivePet);
      if (current && (!choice || current.score > choice.score)) {
        const pos = text.indexOf(part);
        if (part !== text) current.source.part = [pos, pos + part.length];
        choice = current;
      }
    }
    if (choice) choices.push(choice);
  }
  const top = choices.sort((a, b) => b.score - a.score)[0];
  if (!top) return Infinity;
  continuation(c, top);
  result.topic = top.source;
  const second = choices.find((p) => p.source.kind !== top.source.kind && p.score >= 8);
  if (second) {
    continuation(c, second);
    result.related = [second.source];
  }
  return Math.min(top.age.next, second?.age.next ?? Infinity);
}
