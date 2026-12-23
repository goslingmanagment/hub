import type { FanPulseRow } from "@agency_hub_core/contracts";
import type { PulseEvent } from "@agency_hub_core/db";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";

type Cue = NonNullable<FanPulseRow["cue"]>;
type Topic = NonNullable<FanPulseRow["topic"]>;
type Line = { event: PulseEvent; text: string };
type Angle = {
  cue: Cue; topic: Topic;
  // A fan's statement, not a bare keyword or a question about the creator.
  mentions: RegExp;
  // A more recent question, update or resolution makes the suggestion stale.
  covered: RegExp;
  needs?: RegExp;
  tomorrow?: boolean;
};

const dog = /\b(?:my|our|new|adopted (?:a|the)|got (?:a|the)) (?:new )?(?:dog|puppy|pup)\b|(?:моя собака|мой (?:пёс|щенок)|зав[её]л[аи]? (?:собаку|щенка))/iu;
const walking = /\b(?:walks?|outside|outdoors?)\b|(?:на улиц|гуля|прогул)/iu;
const travel = /\b(?:holiday|trip|travels?|vacation|time off|journey|rest|relax|break|days? away|how (?:did it go|was it))\b|(?:поездк|отдохн|отпуск|путешеств|как прошло)/iu;
const workload = /\b(?:busy|workload|deadline|office|job|at work|work (?:going|been)|how(?:'s| is| was) work)\b|(?:дел на работе|завал|нагрузк|много работ)/iu;
const eventOver = /\b(?:how (?:did|was|were)|went|go|enjoy|fun at|had (?:a )?(?:great|good|nice) time|awesome|amazing|awful|cancel\w*|missed|couldn.t make)\b|(?:как прош|понравил|отмен|не попал|удалось)/iu;

const angles: Angle[] = [
  {
    cue: "language", topic: "hobby",
    mentions: /\b(?:teach|show) me (?:just )?(?:one|a|another|some) (?:\p{L}+ )?(?:phrases?|words?)\b|(?:научи меня|научишь меня) (?:слову|фразе|паре слов)/iu,
    covered: /\b(?:another|next|more|second) (?:\p{L}+ )?(?:phrases?|words?|lessons?)\b|(?:ещё одно слово|ещё одной фразе|следующ\p{L}+ урок)/iu,
  },
  {
    cue: "holidayMeal", topic: "food",
    mentions: /\b(?:any special|what(?:'s| is) (?:your|for)|what are you (?:having|cooking) for) (?:christmas |holiday |new year'?s? )?(?:dinner|lunch|meal)\b|(?:что (?:ты )?готовишь на праздник)/iu,
    covered: /\b(?:how about you|what about you|your (?:family|dinner|lunch)|you (?:making|cooking|having)|we (?:make|have)|our (?:dinner|meal))\b|(?:а у тебя|сам готовишь|как у вас)/iu,
  },
  {
    cue: "dogOutside", topic: "pet", needs: dog,
    mentions: /(?:\b(?:scared|nervous|afraid|anxious|doesn.t feel safe|not comfortable|won.t go)\b.{0,45}\b(?:outside|outdoors?|walks?)\b|(?:боится|страшно|не хочет|тревожно).{0,30}(?:улиц|гуля|прогул))/iu,
    covered: walking,
  },
  {
    cue: "newPet", topic: "pet",
    mentions: /\b(?:i|we)(?:'ve| have)? (?:got|adopted|rescued|brought home) (?:a |our )?(?:new )?(?:dog|cat|puppy|kitten)\b|(?:я|мы) (?:взял[иа]?|зав[её]л[аи]?) (?:щенка|кот[её]нка|кошку|собаку)/iu,
    covered: /\b(?:settling|settled|getting used|pet|puppy|kitten|dog|cat|at home|(?:how is|how's) (?:she|he))\b|(?:освоил|привык|как там)/iu,
  },
  {
    cue: "shortTrip", topic: "travel",
    mentions: /\b(?:[Ii]|[Ww]e)\b.{0,90}\b(?:(?:short|little|weekend|business) trip|(?:few|couple of|\d+) days? (?:abroad|in \p{Lu}\p{L}{2,}))(?!\p{L})|(?:[Яя]|[Мм]ы) .{0,45}(?:на (?:пару|несколько) дней в |в коротк(?:ой|ую) поездк)/u,
    covered: travel,
  },
  {
    cue: "longDrive", topic: "travel", tomorrow: true,
    mentions: /\b(?:i|we)\b.{0,60}\b(?:long drive|road trip|driv(?:ing|e) (?:for )?\d+ hours?)\b|(?:мне|нам|я|мы) .{0,40}(?:долгая дорога|часов за рул[её]м)/iu,
    covered: /\b(?:drive|driving|road|ride|trip|journey|arrive\w*|made it|get there)\b|(?:дорог|добрал|доехал)/iu,
  },
  {
    cue: "officeParty", topic: "work", tomorrow: true,
    mentions: /\b(?:our|my|we have a|i have a) (?:company|office|work|staff|team) (?:christmas |holiday |new year.s? )?party\b|(?:у нас|мой|наш|иду на).{0,25}корпоратив/iu,
    covered: eventOver,
  },
  {
    cue: "workload", topic: "work",
    mentions: /\b(?:work(?:'s| has| is| was)\b.{0,30}\b(?:crazy|hectic|busy)|busy (?:at|with) work|swamped at work)\b|(?:много работы|завал на работе|завален работой)/iu,
    covered: workload,
  },
  {
    cue: "holidayPlans", topic: "plans",
    mentions: /\b(?:preparing|getting ready|packing) for (?:my |our |the )?(?:holidays|vacation|trip)\b|(?:собираюсь|готовлюсь) (?:в отпуск|к праздникам)/iu,
    covered: /\b(?:packing|all set|got everything|ready (?:for|to)|how (?:did|was|were)|got back|home again)\b|(?:собрался|готов к|как прош|вернулся)/iu,
  },
  {
    cue: "movieTitle", topic: "hobby",
    mentions: /\b(?:movie|film)\b.{0,90}\b(?:called|title|translation|in (?:english|russia|german|italian|french))\b|(?:фильм|мультфильм).{0,65}(?:назыв|перевод)/iu,
    covered: /\b(?:favorite|favourite|recommend|other movies|other films)\b|(?:любим|посоветуй|другие фильм)/iu,
  },
  {
    cue: "exam", topic: "work", tomorrow: true,
    mentions: /\b(?:i have|i.ve got|my) (?:a |an |my |final )?(?:exam|midterm)\b|(?:у меня|сдаю) (?:завтра )?(?:экзамен|зач[её]т)/iu,
    covered: /\b(?:exam|midterm|pass(?:ed)?|results?|how did it go)\b|(?:экзамен|зач[её]т|сдал|результат)/iu,
  },
  {
    cue: "concert", topic: "hobby", tomorrow: true,
    mentions: /\b(?:i|we)\b.{0,60}\b(?:concert|gig|live show)\b|(?:иду|ид[её]м) на концерт/iu,
    covered: /\b(?:concert|gig|live show|performance|setlist|how did it go)\b|(?:концерт|выступлен)/iu,
  },
  {
    cue: "newHome", topic: "project",
    mentions: /\b(?:i|we)(?:'ve| have)? (?:just |finally )?moved (?:in|into|to (?:a|our|my) new (?:place|house|apartment))\b|(?:я|мы) (?:только что )?переехал[аи]? в нов/iu,
    covered: /\b(?:moved|settling|settled|unpacked|new place|new home|new apartment)\b|(?:обустро|новом месте|распаков)/iu,
  },
];

const stop = /\b(?:cancel\w*|called off|change of plans|changed my mind|passed away|died|hospital|funeral|don't ask|didn't go|couldn't go)\b|(?:больниц|умер|отмен|не спрашивай|не хочу|передумал|не состоял)/iu;
const skip = /\b(?:price|tip|spend|buy|sell|nudes?|porn|onlyfans|fansly)\b|купить/iu;
const gameQuestion = /\b(?:what|which) (?:video )?game (?:are|were|did|do|is)\b|(?:в какую игру|во что играешь)/iu;
const gameReply = /^[\p{L}\d][\p{L}\d ':-]{1,39}$/u;
const coveredGame = /\b(?:game|played|gaming|playing|how (?:did|was) it)\b|(?:игр[ауые]|поиграл)/iu;
const uncertain = /\b(?:if i|if we|wish i|might|maybe|won't|can't|not going|next week|next month|next year)\b|(?:если бы|возможно|не смогу|не пойду|послезавтра)/iu;

/** Enrich an already eligible contact. Never promote a chat based on a keyword.
 * Only fan lines can establish the subject. Team messages and even campaign
 * captions can rule out an angle that has already been used. */
export function findPulseCue(events: PulseEvent[], now: number) {
  const lines: Line[] = events
    .filter((e) => e[0] > now - 14 * DAY && (e[1] === "in" || e[1] === "out" || e[1] === "fundraiser"))
    .map((event) => ({ event, text: (event[10] ?? "").replace(/[’‘]/gu, "'").replace(/\s+/gu, " ").trim() }));
  const discussed = new Set<Topic>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const { event, text } = lines[i]!;
    if (event[1] === "in" && stop.test(text)) break;
    if (event[1] !== "in" || !text || event[5] || event[7] || skip.test(text)) continue;
    const prior = lines[i - 1];
    if (prior?.event[1] === "out" && event[0] - prior.event[0] < 2 * HOUR && gameQuestion.test(prior.text)
      && gameReply.test(text) && !/^(?:not|no|i |nothing|idk|maybe|yes|ok|lol|none|не |нет|да )/iu.test(text)
      && !lines.slice(i + 1).some((line) => !line.text || coveredGame.test(line.text) || line.text.toLowerCase().includes(text.toLowerCase()))) {
      return { cue: "game" as const, topic: "hobby" as const, topicAt: event[0] };
    }
    const statements = text.split(/[.!?…]/u).filter((part) => !uncertain.test(part));
    for (const { cue, topic, mentions, covered, needs, tomorrow } of angles) {
      if (discussed.has(topic) || !statements.some((s) => mentions.test(s)
        && (!tomorrow || (now - event[0] >= 2 * DAY && /\btomorrow\b|завтра/iu.test(s))))) continue;
      if (needs && !lines.slice(0, i + 1).some((line) => line.event[1] === "in" && !line.event[7]
        && event[0] - line.event[0] < 2 * DAY && needs.test(line.text) && !uncertain.test(line.text)
        && !skip.test(line.text) && !stop.test(line.text))) continue;
      if (lines.slice(i + 1).some((line) => !line.text || covered.test(line.text))) {
        discussed.add(topic);
        continue;
      }
      return { cue, topic, topicAt: event[0] };
    }
  }
  return null;
}
