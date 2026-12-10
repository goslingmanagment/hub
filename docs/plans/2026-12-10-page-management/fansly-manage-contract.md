# Fansly: контракт управления страницей (этап 0)

Снято 2026-12-10 с самого сайта на тестовой модели агентства (`FANSLY_TEST_MODEL_*`): `pnpm see:session --bare`
из своего worktree chat-extension, Firefox без окна, выход через SSH SOCKS (не IP прод-хаба). Каждое действие
сделано обычной кнопкой сайта; тела запросов и ответы прочитаны из журнала страницы (`s.net`). Сырые журналы
лежали вне репозитория и удалены после разбора; ниже только формы тел с подставными ID. Синтетические эталоны —
`tests/fixtures/fansly-manage/`.

Отличия от браузера страницы: Firefox вместо Chrome 156, другой выход. Пути, тела и ID от этого не зависят;
порядок заголовков Chrome проверяет стенд `page-browser`.

## 1. Общее

- Все записи — `POST https://apiv3.fansly.com/api/v1/<путь>?ngsw-bypass=true`, тело JSON, ответ
  `{"success": true, "response": …}`. Ошибка — `{"success": false, "error": {"code", "details"}}` со статусом.
- **Ответ `success: true` не доказывает, что правка легла.** `displayName` `""` и `null` Fansly принимает с
  `success` и эхом тела, но имя не меняет (§2.1). Шаг проверки (`verify`, повторное чтение) обязателен для
  каждого маршрута.
- Сайт шлёт свою телеметрию AWS WAF (`*.edge.sdk.awswaf.com/…/telemetry`) — бот-защита Fansly работает в
  браузере сама; живой Chrome страницы её проходит, Hub в неё не вмешивается.
- Редактор автосообщений сайта сохраняет сразу при смене триггера и фильтра тира (отдельный `edit`), ещё до
  «Save». Hub шлёт ровно одну правку на шаг — меньше, чем сайт.

## 2. Маршруты, проверенные вживую

### 2.1 Имя — `manage.display_name`

`POST /account/settings`

```json
{"accountId":"<accountId>","categories":[{"name":"account","inputs":[{"type":1,"name":"displayName","data":"{\"key\":\"displayName\",\"value\":\"<имя>\"}"}]}]}
```

- Поля `label` нет. Ответ — эхо тела. Сопутствующих GET сайт не делает; имя видно в `GET /account/me` и
  `GET /account/settings` (категория `account`, вход `displayName`).
- **Очистить имя нельзя:** `value: ""` (так шлёт сам сайт при пустом поле) и `value: null` — `success` с эхом,
  имя остаётся прежним. Hub не предлагает пустое имя; `verify` ловит такую «молчаливую» неудачу.
- Лимита смен имени за сессию не видно (три записи подряд прошли).

### 2.2 Описание — `manage.profile_bio`

`POST /profile` — полный объект профиля (чтение-правка-запись):

```json
{"accountId":"","avatarId":"<mediaId>","bannerId":"<mediaId>","about":"<текст>","location":"","socials":[],"badges":[]}
```

- `accountId` — пустая строка (так шлёт сайт). `avatarId` / `bannerId` — ID медиа из `GET /account/me`
  (`avatar.id`, `banner.id`); `location` — как в GET. После записи сайт перечитывает `GET /account?ids=<accountId>`.
- Модалка «Edit Profile» нового интерфейса показывает и имя, но в тело `/profile` оно не входит.
- Проверено только на профиле без соцсетей и бейджей (`profileSocials: []`, `profileBadges: []`). Форма
  непустых `socials` / `badges` в POST вживую не снята (в новом интерфейсе есть провайдеры Twitch и YouTube,
  их `providerId` неизвестны) — **для страниц с соцсетями или бейджами маршрут закрыт**. У обеих страниц
  Lilly на 2026-12-10 соцсетей и бейджей нет (проверено по прод-проекции `fansly_page_profile_versions`).

### 2.3 Теги профиля — `manage.tag_add`, `manage.tag_delete`

Окно «Manage your Profile Tags» (кнопка «Tags» на своём профиле).

- Добавить: `POST /contentdiscovery/tags` `{"contentId":"<accountId>","contentType":12000,"tag":"<тег>"}` →
  `{"contentId","contentType":12000,"tag","id":"<tagId>"}`. Пустой `tag` — `500 "error creating tag"`.
- Убрать: перед кликом сайт перечитывает `GET /contentdiscovery/tags`, спрашивает «Remove <тег>?», затем
  `POST /contentdiscovery/tags/delete` `{"tagId":"<tagId>"}` → строка тега.
- В `GET /contentdiscovery/tags` теги профиля — `contentType: 12000`, `contentId` = аккаунт страницы.

### 2.4 Автосообщения — `manage.automated_create`, `manage.automated_edit`

Раздел `/creator/chat` → «Automated Messages».

- Создать: `POST /message/automated`

  ```json
  {"id":null,"accountId":null,"delay":600000,"triggerType":0,"messageTemplate":{"content":"<текст>","attachments":[]}}
  ```

  Ответ — **строка** `"automated message created"`, без ID: новое правило находится только перечитыванием
  `GET /message/automated` (новый ID, которого не было до записи). Поле `cooldown` и `triggerMetadata` при
  создании не шлются. Проверено создание с `triggerType: 0` (выключено); Hub создаёт правило выключенным и
  включает его отдельной правкой — так содержимое проверено до того, как оно начнёт уходить фанам.
- Править: `POST /message/automated/edit` — полный объект:

  ```json
  {"id":"<ruleId>","accountId":"<accountId>","triggerType":15,"triggerMetadata":"{\"subscriptionTierId\":\"<tierId>\"}","delay":600000,"cooldown":3600000,"messageTemplate":{"type":1,"attachments":[],"likes":[],"content":"<текст>"}}
  ```

  - `delay` и `cooldown` — миллисекунды (в интерфейсе секунды: 600 → `600000`). Ответ — сохранённый объект.
  - `messageTemplate.likes: []` — в теле есть, в GET нет; `senderId` — в GET есть, в теле нет. Поля `price`
    в теле нет. У свежесозданного `POST /message/automated` правила `messageTemplate.type` отсутствует в GET до
    первой правки, где композер сайта (`new zd()`) пишет `type: 1`.
  - Вложения (`messageTemplate.attachments`): при сохранении правки существующего правила с вложениями композер
    сайта (`app-group-message-input.saveMessage`) шлёт каждый элемент как
    `{"messageId":null,"pos":<index>,"contentId":"<id>","contentType":<type>}`. Hub сохраняет существующие
    вложения правила как есть (добавлять, удалять и менять их запрещено, readback сверяет сохранность).
  - `triggerMetadata` — **строка JSON или `null`**: `""` у правила без фильтра (так в GET), `null` — «Any tier»
    (кнопка «Clear Filter» сохраняет сразу), `"{\"subscriptionTierId\":\"<tierId>\"}"` — один тир. Сервер
    дописывает в хранимые метаданные `subscriptionTierName` (его видно в GET и в прод-строках `trigger_type = 15`).
  - Триггеры интерфейса: New Follower `3`, New Subscriber `15`, New Gift Link Subscriber, Subscriber Renew,
    Gift Link Subscriber Renew, New Tip, Disabled `0`.
- Вложения: выбор из волта открывает окно прав медиа («Limit who can see this», по умолчанию «Subscribe any
  tier») — «Attach» записал бы права медиа отдельными запросами. Вживую не нажимали: в v1 вложения правила
  только сохраняются как есть (равенство с прочитанным), новые не добавляются.
- Удаление (только для разбора теста, в v1 закрыто): `POST /message/automated/<ruleId>/delete` с телом `{}` →
  `"automated message deleted"`, без подтверждения.
- Окно живого триггера `15` на тестовой модели (подписчиков 0, задержка правила 10 мин) — около двух минут,
  затем правило выключено и удалено.

### 2.5 Тиры — `manage.tier_edit`, `manage.tier_order`

Раздел `/creator/plans` → «Subscription Tiers».

- Править: `POST /subscriptions/tiers/<tierId>` — полный объект:

  ```json
  {"id":"<tierId>","accountId":"<accountId>","name":"<имя>","color":"#444444","price":5000,"pos":0,"maxSubscribers":0,"maxSubscribersReached":false,"subscriptionBenefits":["…"],"includedTierIds":[],"options":[],"plans":[{"id":"<planId>","status":1,"billingCycle":30,"price":5000,"useAmounts":0,"uses":0,"promos":[]}]}
  ```

  - Поля, которых нет в `GET /subscriptions/tiers`: `maxSubscribersReached: false`, `options: []`,
    `plans[].uses: 0`. Всё остальное — как в GET, без изменений (верхнее `price` тира отличается от цен планов
    и тоже сохраняется как есть).
  - После записи сайт перечитывает `GET /subscriptions/tiers`.
  - Проверено на тире с `promos: []`; планы с непустыми `promos` вживую не сняты — для них маршрут закрыт.
    У тиров Lilly на 2026-12-10 `promos` пусты.
- Порядок: стрелки ↑/↓ → `POST /subscriptions/tiers/order` с **голым массивом** ID всех тиров в новом порядке;
  ответ — тот же массив. После записи `pos` тиров становятся явными `0..n-1` (до этого у тестовой модели все
  были `0`).

### 2.6 Стены — `manage.wall_save`, `manage.wall_order`

Карандаш у полосы стен на профиле → окно «Walls»; значок ⤧ — режим порядка (перетаскивание).

- Создать: `POST /wall/create` `{"id":null,"accountId":"<accountId>","name":"<имя>","description":"","metadata":"","private":1}`
  → `{"id":"<wallId>","accountId","name","copyFrom":null,"description":"","pos":null,"private":1,"metadata":""}`.
  Новая стена получает `pos: null` до ближайшего `editorder`.
- Переименовать — тот же `POST /wall/create` с `"id":"<wallId>"` и остальными полями стены.
- После записи сайт перечитывает `GET /account/walls?correlationPostIds=`.
- Порядок: `POST /wall/editorder` `{"wallOrder":[<все ID стен, главная первой>]}` — уходит сразу при отпускании;
  ответ — массив.
- Удаление (только для разбора теста, в v1 закрыто): `POST /wall/delete` `{"wallId":"<wallId>"}` → `null`, после
  подтверждения «Delete this wall?».
- В окне создания есть «Main Feed», «Copy all posts» и для скрытой стены «Collect FYP-only clips here»
  (это `metadata` `{"fypWall":1}`). Вживую не включали: в v1 `metadata` стены только сохраняется как есть.

### 2.7 Закрепы — `manage.pin_add`, `manage.pin_move`, `manage.pin_remove`

Меню «…» поста в ленте своего профиля (на странице поста пунктов закрепа нет).

- Закрепить: `POST /profile/pinned` `{"postId":"<postId>","pos":0,"wallId":"<wallId>"}` (стена — та, что открыта на
  профиле) → строка закрепа. Позиции соседей сервер не пересчитывает: два закрепа могут получить `pos: 0`.
- Сдвинуть: `POST /profile/pinned/update` `{"postId","direction":1|2,"wallId"}` (`1` — вверх, `2` — вниз) → весь
  список закрепов стены с пересчитанными `pos` `0..n-1`.
- Открепить: `POST /profile/pinned/remove` `{"postId","wallId"}` → строка закрепа; позиции оставшихся не
  пересчитываются (дыра в `pos`).
- Закрепы — в `GET /account/me` → `pinnedPosts[]` `{postId, accountId, pos, wallId, createdAt}`.

## 3. Не проверено (маршрут остаётся `unverified`)

- `manage.post_edit` (`POST /post/<postId>/edit`) и `manage.post_walls` (`POST /wall/postedit`). На тестовой
  модели нет поста с ограничением ответов (62 поста ленты, ни у одного нет `replyPermissionFlags`), а новый
  пост по брифу не публикуется. Что известно из чтений: `GET /post?ids=` отдаёт `wallIds: []` даже у поста на
  недефолтной стене и не содержит `pinned` / `pinWallIds`; принадлежность стенам видна только в
  `GET /account/walls?correlationPostIds=<postId>` (`hasCorrelationPostId: true` у стены), закрепы — в
  `account.me.pinnedPosts`. Оба маршрута закрыты для всех постов до съёмки на посте со стеной, закрепом и
  ограничением ответов.
- Создание правила сразу с `triggerType` `3` / `15` (снято создание выключенного и правка до `15`).
- Непустые `socials` / `badges` в `/profile`, непустые `promos` в планах тира, `metadata` FYP-стены.

## 4. Откат тестовой модели (P0-9)

Повторное чтение 8 GET после всех шагов против снимка до них: теги, автосообщения, стены (имена, `pos`,
`private`, `metadata`), закрепы, посты и стены постов — без расхождений. Два принятых расхождения:

1. `displayName`: было `null`, стало коротким именем модели — Fansly не даёт очистить имя (§2.1).
2. Тиры: `pos` были все `0`, стали `0, 1, 2, 3` — порядок показа тот же (после ↓ и ↑ сервер пишет явные позиции).

Тестовая стена удалена, тестовое правило удалено, тестовый закреп снят, позиции закрепов выровнены как были.
