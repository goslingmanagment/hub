import type { ContactConcern, ContactSignal, ContactSource } from "@agency_hub_core/shared";
import { normalize, reaction, type Conversation, type Line } from "./fan-contact-conversation.ts";
import { contactPatterns as patterns } from "./fan-pulse-context.ts";
import { DAY, HOUR } from "./fan-pulse-metrics.ts";
import { contactBoundary } from "./fan-source-review.ts";

const trust = /\b(?:don'?t trust (?:you|this chat)|(?:am i|not) (?:really |even )?(?:talking|chatting) (?:to|with) (?:the real )?(?:you|u)|are you (?:really you|a (?:real person|bot|chatter)|an agency)|is (?:that|this|it) (?:really|actually) you|who (?:is|am i) (?:really |actually )?(?:replying|responding|texting|talking to)|(?:you|someone) (?:is |are )?(?:running|runs) (?:this|the|your) (?:page|account|chat)|your (?:agency|manager) (?:texts?|writes?|replies))\b|ты бот|кто (?:мне )?отвечает|тут менеджер|ты сама пишешь/iu;
const attention = /\b(?:(?:you|u) (?:just |still |always |keep )?(?:ignored me|ignoring me|lying to me|lied to me|disregarding|blaming me|don'?t listen|never (?:listen|reply|answer))|(?:you|u) (?:didn'?t|don'?t|won'?t) (?:even )?(?:read my|respect my|care about me|answer me)|disregarding (?:any of )?my|(?:lying about|blaming me for|ignoring my|you ignored that)|(?:you|this|that) (?:was |is |are |feels? )(?:really |so |very )?(?:rude|disrespectful|insulting|pushy|unfair))\b|никак(?:ого|ой) внимания|ты (?:игнорируешь|меня игнорируешь|не читаешь мои)/iu;
const tone = /\b(?:stop (?:trying to )?wasting (?:my|our) time|(?:you|u|ur)(?:'re| are| r) (?:so )?(?:pathetic|useless|worthless|a freeloader|a (?:fucking )?(?:loser|idiot|moron|waste))|(?:our|my|this) (?:sessions?|conversations?|chats?|time|attention) (?:isn'?t|aren'?t|is not|are not) (?:worth it|free)|(?:don'?t|can'?t|won'?t|not gonna) (?:keep |just )?(?:talk|chat|spend time|continue (?:talking|chatting))(?: with (?:you|u)| to (?:you|u))? (?:unless|without|for free)|(?:pay|tip) (?:me )?(?:first )?before (?:you|u) (?:start )?(?:talking|texting|messaging)|you never (?:even )?(?:open|tip|spend))\b|не трать моё время|хватит тратить мо[её] время|бесплатно не общаюсь/iu;
const payment = /\b(?:paid|paying|bought|subscription|subscr\w+|subbed|tipped|spent|purchas\w+|price|money|unlocked|donated)\b|[$€£]|оплат|подпис|купил/iu;
const goods = /\b(?:order|custom|video|photos?|pictures?|content|purchase|subscription|promised|delivery|access|rewards?|gift|file|clip)\b|заказ|фото|видео|доступ|обеща/iu;
const elsewhere = /\b(?:my (?:customer|client)|the customer|ebay|amazon|(?:not|never) (?:been )?disappointed|yet to be disappointed|you(?:'re| are| could be) (?:too )?disappointed|if i (?:don'?t|can'?t)|you (?:can'?t|cannot|couldn'?t) (?:see|find|access)|(?:another|other|one) (?:girl|creator)|want you to (?:feel|be) disappointed|don'?t be disappointed|more than one (?:girl|creator))\b/iu;
const complaint = /\b(?:you (?:scammed|overcharged|charged) me|charged (?:me )?twice|(?:want|need|request(?:ed)?|ask(?:ed)? for) (?:a |my |the )?refund|disappointed (?:with|by|in) (?:you|your)|what i (?:ordered|paid for) (?:wasn'?t|isn'?t))\b|верни(?:те)? деньги|списали дважды/iu;
const unsatisfied = /\b(?:underwhelmed|underwhelming|no (?:art|effort)|(?:wasn'?t|not|isn'?t) (?:at all |exactly |like |what |as ){0,3}i (?:asked|wanted|ordered|expected|excepted|paid)|not (?:at all )?as expected|refund me|rip ?off)\b|не то что (?:я )?(?:заказывал|просил)/iu;
const missing = /\b(?:(?:didn'?t|never|not|haven'?t) (?:even |ever |actually |still )?(?:get|got|receive[dr]?|gotten) (?:what|my|the|that|this|all|it|them|anything)|still waiting for|(?:can'?t|could(?:n'?t| not)|cannot) (?:even |actually |still )?(?:get access|see|find|access|open|unlock) (?:it|them|that|this|the|what|my|any))\b|не получил|не прислала|не могу найти|не наш[её]л/iu;
const asksUse = /\b(?:can|may|could) i (?:take|keep|save|record|make|use|screenshot|download)\b|можно (?:мне )?(?:сохранить|записать|скачать|сделать скрин)/iu;
const material = /\b(?:screen ?shot\w*|screen ?record\w*|save|download|your (?:photos?|videos?|content|images?))\b|скрин|скачать|сохранить фото/iu;
const pressure = /\b(?:how much (?:to|for you to) (?:meet|come over|visit)|(?:give|send) me your (?:address|number)|(?:can|may|could|will|would|do|want|like|let's) (?:we |you |to )?(?:meet|see you) (?:in person|irl)|(?:no amount of money|not even for).{0,55}(?:you (?:would|will)|would (?:you|convince)|[$€£]|\d+))\b|ни за какие деньги|даже за деньги|встретимся лично/iu;
function lostContact(text: string) {
  if (!/\b(?:subbed|subscri\w+|after i paid)\b|подпис(?:ал|к)|после оплаты/iu.test(text) || elsewhere.test(text)) return false;
  return /\b(?:(?:our chats?|the conversation|talking to you|chatting with you).{0,110}(?:meaningless|pointless|changed for the worse|worse than before)|(?:you|u) (?:just |completely )?(?:stopped (?:replying|responding|talking to me)|started ignoring me))\b|(?:перестала отвечать|общение потеряло смысл)/iu.test(text);
}
function issue(text: string, previous = ""): ContactConcern | undefined {
  if (patterns.permission.test(text) || asksUse.test(text) && material.test(text)) return "permission";
  if (patterns.escalates.test(text) && (pressure.test(text) || privateRequest.test(previous))) return "consent";
  if (trust.test(text) || /\b(?:improve the experience|do better)\b/iu.test(text) && /\b(?:suspicious|fake|not really you)\b/iu.test(text)) return "trust";
  if (attention.test(text) || lostContact(text)) return "attention";
  if (elsewhere.test(text)) return;
  if (complaint.test(text)) return "complaint";
  if (!(goods.test(text) || payment.test(text) || payment.test(previous))) return;
  if (missing.test(text) && !/\b(?:find (?:the |any )?information|get (?:my |the )?haircut|get them dirty|paycheck|pay check|see them (?:move|shake)|getting paid|receive my salary|see it.{0,30}censored)\b/iu.test(text)
    && (/\b(?:still waiting for|didn'?t get what|subscription|subscr\w+|subbed|my order|access|promis\w+|posts?|gift|custom|paid|purchase|unlocked|donated|delivery|you sent|you were going to)\b|заказ|подписк|прислал|оплат|не наш[её]л|не могу найти/iu.test(text) || payment.test(previous))) return "missing";
  if (unsatisfied.test(text) || /\b(?:paid|spent) (?:[$€£]?\d+(?:[.,]\d+)? (?:bucks |dollars )?)?for nothing\b|зря (?:платил|заплатил|купил)/iu.test(text) ||
    patterns.complaint.test(text) && !missing.test(text)) return "complaint";
}

/** Sibling text stops here. Only a reader who can open that chat sees the cue to check it. */
export function branchAttention(side: "fan" | "us", words: string) {
  return side === "fan" ? !!issue(normalize(words)) : teamTone(normalize(words));
}

const spendingReproach = /\b(?:no money|don'?t have (?:any )?money).{0,55}spend(?:ing)?.{0,32}on other(?:s| people| girls| creators)|\bspend(?:ing)?.{0,40}on other(?:s| people| girls| creators).{0,55}don'?t have (?:any )?money\b/iu;
function teamTone(text: string) {
  return tone.test(text) || spendingReproach.test(text) ||
    /\b(?:(?:wanna|going to|gonna|here to|again to|to) waste my time|(?:sessions?|conversations?|chats?) (?:just |really )?(?:aren'?t|isn'?t) worth it|(?:if (?:you|u) (?:really )?want (?:me )?to (?:chat|talk|text|reply)|(?:talk|chat) (?:with|to) (?:you|u|me)).{0,30}(?:tip me|pay me|open (?:that|this|the)))\b/iu.test(text);
}

const price = /(?:[$€£]\s*\d|\d+\s*(?:[$€£]|usd\b|dollars?\b)|\b(?:the price is|would cost)\b)/iu;
const objection = /\b(?:that(?:'s| is)|it(?:'s| is)) (?:a (?:little|bit) )?too much(?: for me)?[^\p{L}]*$/iu;
const finance = /\b(?:financial (?:issues?|trouble|situation|problems?|difficulties)|money is tight|tight (?:on money|budget)|broke right now|low on (?:cash|funds|money)|struggl\w* financially|can'?t afford|(?:i'm|i am|we're|i live) on a (?:tight |limited )?budget|(?:have|need) to pay (?:my |the )?bills|(?:don'?t have|haven'?t) anything to spend)\b|тяжело с деньгами/iu;
const contentLimit = /\b(?:(?:consume|consuming|watch|view|look at) (?:a (?:little|bit) )?less (?:porn|nsfw|adult|nude|explicit|content|of (?:this|the))|(?:trying to|want to|need to|should) (?:stop|quit|cut (?:back|down) on) (?:looking at |watching |buying )?(?:porn|(?:these |your |adult )?(?:videos|photos|content)))\b|(?:меньше|перестать) (?:смотреть|покупать) (?:видео|фото|порно|контент)/iu;
const loss = /\b(?:death (?:in (?:my|our|the) family|of (?:my|our))|funeral|grief|grieving|mourning|bereave\w*|lay (?:him|her|them) to rest|(?:had to |having to )put (?:him|her|(?:my|our) (?:dog|cat)) (?:to sleep|down)|lost (?:my|our) (?:\w{1,15} ){0,2}(?:dad|mom|mum|mother|grand\w*|father|brother|sister|friend|cat|dog|pet|aunt|uncle|son|daughter|wife|partner|child|husband)|passed away|(?:he|she|father|mother|dad|mom|mum|wife|husband|friend|brother|sister|grandpa|grandma|son|cat|dog|pet) died|family emergency)\b|похорон|уш[её]л из жизни|семейная трагедия|умер(?:ла|ли)?(?!\p{L})/iu;
const health = /\b(?:cancer|surgery|recovering from (?:an? )?(?:injury|accident|operation)|having (?:an? )?operation|surgeries|post.op|pain medication|mri|(?:car|cycling|bike|traffic|skiing) accident|an? (?:concussion|broken (?:leg|arm|back|knee|ankle|bone|foot))|in hospital|(?:in|to) (?:the )?emergency (?:ward|department)|(?:in|to|of) (?:the |a )?(?:icu|hospital|emergency room)|hospitali[sz]ed|pneumonia)\b|в больниц|попал в аварию|(?:подготовка к |после |перед |будет |сделал\p{L}* )операци[яийюе]|реанимаци/iu;
const jobLoss = /\b(?:i (?:just |recently |have |have just )?(?:lost my job|was (?:fired|laid off)|got (?:fired|laid off))|i'?ve (?:just |recently )?lost my job|my (?:job|position) (?:was |got )?cut)\b|меня (?:сократили|уволили)|потерял[аи]? работу/iu;
const notPersonal = /\b(?:work(?:ing)? (?:in|at|for)|intern(?:ship)?|(?:a|the|my) (?:patient|nurse)|my clients?|hospital (?:is|was)|construction in|would end up|to see you|your surgery|shall have|hot doctor|sexy nurse|think i need surgery|surgery on you|car accident i saw|just kidding|study|medical student|residency|by accident|your (?:job|trip|pets?|dog|cat|studies|own))\b|в больнице работ/iu;
const separatedPet = /\b(?:miss(?:ing)? (?:my|our) (?:old |little )?(?:dog|cat|pet)|(?:my|our) (?:dog|cat|pet).{0,40}(?:quarantine|missing|can'?t (?:be|live) with me|veterinarian|vet bills))\b/iu;
export function delicate(text: string) {
  if (/\b(?:died laughing|lost my (?:cat|dog) allergies|almost died (?:of|from) laughter|(?:battery|phone|connection|computer|car) died|my dead phone|lost my (?:friend|dad|mom) in (?:a )?game)\b/iu.test(text)) return false;
  return jobLoss.test(text) || loss.test(text) || separatedPet.test(text) || health.test(text) && !notPersonal.test(text) &&
    /\b(?:i|my|me|we|our|she|he|his|her|after|they|went|just had|was|saw|had to|had surgery|getting|concussion|due to|broke my|is in|been|spent|mom|dad)\b|(?:я |позвоночник|мам|пап|дедуш|бабуш|мне |моих)/iu.test(text);
}

const contactLimit = /\b(?:if i (?:ever )?(?:need|want) (?:any|some)thing.{0,45}(?:text|message|write|contact|reach out)|(?:write to|text|message|contact) you myself|give me (?:some |a little )?space|(?:^|i |we |i just |i really )need (?:some |a little )?space(?! (?:for my|to store|on my|in my))|rather not talk|not ready to talk|don'?t push me|don'?t (?:feel the need|feel obligated|have) to (?:reach out to|contact|message|text) me (?:again|anymore)|(?:never|please don'?t ever) (?:contact|message|text) me (?:again|anymore))\b|сам напишу.{0,35}если|не навязывай|не хочу общаться/iu;
const takingTime = /\b(?:(?:taking|need|on|take|having|want|going on) (?:to take )?a (?:little |short |small )?break (?:from (?:this (?:site|place|app|website)|here|fansly|onlyfans|social media)|for (?:now|a while|a few days)|until|till)|(?:leaving|going) on (?:my own |a )?break.{0,28}(?:be back|return\w*)|still on (?:a )?break|i(?:'m| am|m|'ll| will)? (?:stepping (?:back|away)|stay(?:ing)? away|tak(?:e|ing) time off|leaving|quit(?:ting)?) (?:from )?(?:this (?:site|app|website|place)|fansly|onlyfans|here))\b|беру паузу|нужен перерыв (?:от|в) общени/iu;
const initiative = /\b(?:i(?:'ll|ll| will|'m going to|m going to| am going to) (?:try to |probably |definitely )?(?:text|message|write|contact|reach out|hit you up|dm|ping|reply|come back|be back|return|talk to|tell) (?:you |u |to you )?(?:more )?(?:tomorrow|when|once|after|later|this weekend|next week)|(?:talk|text|write|get back) to you (?:tomorrow|when i|after i|later))\b|сам (?:напишу|буду писать)|напишу (?:завтра|когда|через)|завтра напишу/iu;
const agreed = /\b(?:i(?:'ll| will|ll) (?:wait|be (?:right )?here|be waiting for you)|(?:come (?:back|say hi)|(?:text|write|message) me|see you|talk to you|tell me) (?:when|once|whenever|tomorrow|then|later|soon)|until then|enjoy (?:your|the) break)\b|напиши (?:когда|потом|как|завтра)|буду (?:здесь|ждать)/iu;
const withdrawal = /\b(?:no longer|don'?t (?:want|need)|rather you didn'?t|not anymore|changed my mind|never mind)\b|передумал|не стоит писать/iu;
const welcome = /\b(?:(?:message|text|write(?: to)?|contact|dm|check in (?:with|on)|reach out to|say (?:hi|hello) to|ping) me (?:whenever|any ?time|first|sometimes|from time to time|once in a while|when(?:ever)? (?:you|u) (?:want|feel like|wish|like)|as often as you (?:want|like)|more often)|hit me up (?:anytime|whenever)|(?:don'?t (?:mind|bother me)|(?:love|like|enjoy) it) (?:when|if|that) (?:you|u) (?:text|message|write|contact|dm|reach out|say hi|say hello)(?: me)? first|(?:you|u) (?:can always|are (?:always )?(?:free|welcome) to) (?:write to|text|message|contact) me|whenever (?:you|u) want to (?:write|talk|chat) (?:with|to) me.{0,6}feel free)\b|пиши (?:мне )?(?:иногда|первой|когда захочешь|в любое время)|рад когда ты пишешь первой/iu;
const appreciate = /\b(?:thank(?:s| you| u)(?: so much| very much| again)? (?:for |that )?(?:thinking (?:about|of) me|texting(?: me)?|reaching out|checking (?:up |in )?(?:on|with) me|messaging me|checking in|asking (?:about|how)|being there|being (?:here|so kind|so caring)|remembering|not forgetting)|i (?:always |really |definitely |actually |just |very much |do ){0,3}(?:love|like|enjoy|miss(?:ed)?|appreciate) (?:our |just |these |this |having |to |to just ){0,2}(?:(?:talk(?:ing)?|chat(?:ting)?|writing|texting) (?:with|to) (?:you|u)|chats|conversations|hearing from you|keeping in touch))\b|спасибо что (?:написала|помнишь)|(?:нравится|люблю) (?:с тобой общаться|наши разговоры|общаться с тобой)/iu;
const privateRequest = /\b(?:i (?:want|wanna|wish).{0,55}(?:in person|irl)|show (?:me )?your face|reveal your face|meet (?:in person|irl)|your phone number)\b|покажешь лицо|решила открыться|дашь (?:мне )?номер/iu;
const ideas = /\b(?:(?:any|have|got|give me|give us|offer|about|your) (?:some |any |more |new |other )?(?:suggestions|proposals|ideas|recommendations|options)|(?:would|can|could) you (?:please )?(?:help me|check|explain|confirm)|(?:i (?:asked|wanted to ask) you|(?:let me|lemme) know (?:when|what|if|how|why)))\b|подскажи|ответь мне|что посоветуешь/iu;

// Never remove a second, independent request to stop. The source stop and team boundaries
// continue to apply separately from this interpretation of a particular sentence.
function asksToStop(l: Line, lastWords: number) {
  let text = l.words.replace(/\b(?:my mind|my brain|my thoughts) (?:won't|wouldn't|doesn't) leave me alone\b/giu, " ");
  text = text.replace(/\b(?:(?:i |and )?(?:can'?t|cannot|couldn'?t|can not)|i won't) stop (?:messaging|texting|contacting) (?:you|u)\b/giu, " ")
    .replace(/\b(?:if|when|why|because) (?:you|u) don'?t (?:message|text|contact|write to|dm) me\b/giu, " ")
    .replace(/\b(?:she|he|they|who) (?:just )?(?:won't|doesn't|wouldn't|didn't) leave me alone\b/giu, " ");
  if (lastWords - l.at >= 12 * HOUR && !/\b(?:never (?:text|message|contact|write|dm)|n?ever again|anymore|for good)\b/iu.test(text)) {
    text = text.replace(/\b(?:thinking|feeling|sort of).{0,55}(?:like |["“])(?:please )?leave me alone\b/giu, " ")
      .replace(/\b(?:she|he|they) (?:needed|had) to stop (?:texting|messaging|contacting) me\b/giu, " ")
      .replace(/\bso (?:that )?(?:she|he|they)(?: will| would|'ll|'d) leave me alone\b/giu, " ")
      .replace(/^(?:and|but|how come) you don'?t (?:text|message|dm) me\s*[?？]/iu, " ")
      .replace(/^(?:then |you )?(?:better|should) stop (?:texting|messaging) and (?:go to (?:sleep|bed)|get some (?:sleep|rest))\b/iu, " ");
  }
  return contactBoundary([{ kind: "fan", text, tipText: "" }], []) === "opt_out";
}

function preference(c: Conversation, fans: Line[], result: ContactSignal) {
  const last = fans.findLast((l) => /\p{L}/u.test(l.words.replace(/https?:\/\/\S+/giu, "")))?.at ?? 0;
  let changed = false;
  for (let i = fans.length - 1; i >= 0; i--) {
    const l = fans[i]!;
    if (asksToStop(l, last)) {
      result.distance = { ref: l.ref, kind: "stop", ...reaction(c, l) };
      break;
    }
    const text = l.words;
    if (!result.distance && contactLimit.test(text)) result.distance = { ref: l.ref, kind: "distance", ...reaction(c, l) };
    if (!result.distance && last - l.at < 3 * DAY && takingTime.test(text) &&
      !/\b(?:did you|are you|was on|not taking|no longer|had a break)\b/iu.test(text) &&
      !fans.slice(i + 1).some((m) => /\b(?:i(?:'m| am|m) (?:back|here again)|back (?:for good|from)|break is over)\b|я вернулся/iu.test(m.words))) {
      result.distance = { ref: l.ref, kind: "break", ...reaction(c, l) };
    }
    if (!result.distance && last - l.at < DAY && (initiative.test(text) || /\bwill reach out\b/iu.test(text)) && !/\b(?:sleep|wake up|bed)\b|просну|спать/iu.test(text)) {
      const ack = c.lines.find((m) => m.at > l.at && m.at - l.at < 2 * DAY && m.side === "us" && agreed.test(m.words));
      if (ack && last <= ack.at + HOUR) result.distance = { ref: l.ref, kind: "initiative", next: ack.ref };
    }
    if (withdrawal.test(text) && /\b(?:text|write|chat|contact|message|talk)\b|писать|общаться/iu.test(text)) changed = true;
    if (!changed && !result.welcome && !result.distance && welcome.test(text) && !/\b(?:he|she|they|my friend) (?:would |can |will )?(?:write|text|message|contact)\b/iu.test(text) &&
      !/\b(?:but not|during|only|except|after|unless|if i|when you (?:wake|finish|are done)|ready to take|you mean)\b|[?？]/iu.test(text)) {
      result.welcome = { ref: l.ref, kind: "welcome", ...reaction(c, l) };
    }
    if (!result.appreciation && c.now - l.at < 90 * DAY && appreciate.test(text)) {
      result.appreciation = { ref: l.ref, kind: "thanks", ...reaction(c, l) };
    }
  }
  if (result.distance) delete result.welcome;
}

function refused(c: Conversation, l: Line, index: number) {
  const following = c.lines[index + 1];
  if (following?.side === "us" && following.at - l.at < HOUR && (!following.reply || following.reply === l.ref)
    && /^(?:i (?:need|have|want) to stop|please stop|stop now|я (?:должен|хочу) остановиться|хватит)[^\p{L}]*$/iu.test(l.words)
    && /\b(?:don'?t stop|keep going|don'?t you dare stop)\b|не останавливайся|продолжай/iu.test(following.words)) return following;
  if (!privateRequest.test(l.words)) return;
  for (const next of c.lines.slice(index + 1, index + 4)) {
    if (next.side !== "us" || next.at - l.at > 14 * HOUR) break;
    if (next.at - l.at <= HOUR && /^(?:no|nope|нет|не буду|не хочу|i won't|i don't do that)[^\p{L}]*$/iu.test(next.words) ||
      /\b(?:i (?:only (?:play|chat|meet) here|won't meet|don'?t meet)|only (?:here|on this site)|against the rules)\b|общаюсь только здесь/iu.test(next.words)) return next;
  }
}

// Show both statements, without claiming which terms apply or that an order was made.
function checkTerms(previous: Line | undefined, current: Line) {
  if (!previous || previous.side !== "us" || current.at - previous.at > HOUR) return;
  const refusal = /\b(?:won't|don'?t|can'?t|cannot|never|not going to) (?:do|make|send|include|show|reveal|offer)\b|не (?:делаю|покажу|показываю|могу показать|сделаю)/iu;
  const condition = /\b(?:charge extra|extra (?:fee|charge)|costs? extra|only (?:for|with) (?:a |an )?(?:subscription|extra|additional)|(?:can|could) (?:do|make|send|include|show).{0,42} for (?:[$€£]|\d))|за доплату|за дополнительную плату/iu;
  const a = previous.words, b = current.words;
  if (!(refusal.test(a) && condition.test(b) || refusal.test(b) && condition.test(a))) return;
  const subject = [/\b(?:my |your )?face\b|лиц[оа]/iu, /\b(?:video |private )?calls?\b|звон[ко]/iu, /\b(?:meet|meetings?|irl)\b|встреч/iu];
  return subject.some((item) => item.test(a) && item.test(b)) ? previous : undefined;
}

// An unfinished exchange is a reason to check for a continuation, never an order,
// payment or commitment by itself.
function lastArrangement(fan: Line, replies: Line[], add: (kind: ContactConcern, l: Line, context?: Line) => void) {
  const follow = replies.find((m) => m.side === "us" && m.at - fan.at < 14 * HOUR);
  if (!follow) return;
  if (/\b(?:let me think (?:it over|about (?:it|that))|i (?:need|want) (?:a little |some )?time to (?:think|decide))\b|дай (?:мне )?подумать|мне надо подумать/iu.test(fan.words)
    && /^(?:for sure|of course|sure|take your time|no rush|no worries|okay|ok|конечно|хорошо|не спеши)(?!\p{L})/iu.test(follow.words)) add("thinking", fan);
  if (follow.at - fan.at < HOUR && /\b(?:\d+ (?:for (?:the |a )?)?custom|custom (?:for sure|please|for \d+)|i(?:'ll| will) (?:take|order) (?:the |a )?custom)\b|возьму (?:этот )?кастом/iu.test(fan.words)
    && /\b(?:waiting|i(?:'ll| will) wait|let me know|tell me when|we can start)\b|буду ждать/iu.test(follow.words)) add("terms", fan);
  if (/^(?:let'?s |we can |can we )?(?:start|begin|начн[её]м|начинай)[^\p{L}]*$/iu.test(fan.words) &&
    /\b(?:we|i|let'?s) (?:can |will )?(?:begin|start)\b|начн[её]м/iu.test(follow.words)) add("start", fan);
}

/** A date, words, and what followed. No inferred resolution, sanction or automatic pause. */
export function readContext(c: Conversation, lookback: Line[], result: ContactSignal) {
  const { lines, now } = c;
  const fans = lines.filter((l) => l.side === "fan");
  preference(c, [...lookback, ...fans], result);
  const hits = new Map<ContactConcern, ContactSource>();
  const add = (kind: ContactConcern, l: Line, context?: Line) => {
    if (hits.has(kind)) return;
    const next = context && context.at > l.at ? {} : reaction(c, l);
    hits.set(kind, { ref: l.ref, kind, ...(context && { context: context.ref }), ...next });
  };
  let depth = 0, team = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    const text = l.words;
    if (lines.length - i <= 50 && now - l.at <= 175 * DAY && l.side === "us" && spendingReproach.test(text)) add("tone", l);
    if (now - l.at > 90 * DAY) {
      if (lines.length - i > 50 || now - l.at > 175 * DAY) break;
      if (lines.length - i <= 5 && l.side === "fan" && lostContact(text)) add("attention", l);
      continue;
    }
    if (l.side === "us") {
      if (++team <= 8 && teamTone(text)) add("tone", l);
      if (team <= 5 && now - l.at < 14 * DAY) {
        const earlier = checkTerms(lines[i - 1], l);
        if (earlier) add("conditions", l, earlier);
      }
      continue;
    }
    depth++;
    const prior = lines[i - 1];
    const near = prior && l.at - prior.at <= HOUR ? prior : undefined;
    const refusal = refused(c, l, i);
    const kind = issue(text, near?.words);
    if (depth === 1 && now - l.at < 14 * DAY) lastArrangement(l, lines.slice(i + 1, i + 4), add);
    if (refusal) add("consent", l, refusal);
    else if (kind && (depth <= 15 || !["attention", "trust"].includes(kind))) {
      add(kind, l, near && (kind === "missing" || kind === "complaint") && payment.test(near.words) ? near : undefined);
    } else if (ideas.test(text) && (depth === 1 || depth <= 3 && l.reply) && !patterns.withdrawn.test(text)) {
      add("clarify", l, l.reply ? lines.find((m) => m.ref === l.reply) : undefined);
    }
    if (delicate(text)) add("delicate", l);
    if (contentLimit.test(text)) add("contentLimit", l);
    if (patterns.budget.test(text) || finance.test(text)) {
      add("budget", l);
      if (depth <= 4) {
        const offer = lines.slice(i + 1, i + 6).find((m) => m.side === "us" && m.at - l.at < HOUR &&
          /\b(?:i can (?:do|give|offer)|how about|would you like|i'll give|i(?:'ve|ve)? (?:made|added|applied)).{0,38}\b(?:discount|cheaper|off|special price)\b|(?:могу (?:дать|сделать)|сделала) скидку/iu.test(m.words));
        if (offer) add("afterBudget", offer, l);
      }
    }
    else if (near?.side === "us" && price.test(near.words) && objection.test(text)) add("budget", l, near);
  }
  result.nuances = [...hits.values()];
}
