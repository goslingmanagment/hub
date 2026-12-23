# ChatGoose Doctor

Программа на Go для ПК чаттеров: находит, на каком шаге пропадает связь с Hub и обрываются превью ChatSpace. Работает, пока открыто окно. Модуль стоит отдельно от pnpm-сборки Hub.

Окно рисует Wails v3 (WebView2 на Windows, WKWebView на Mac) со страницей из `ui/`. Если WebView2 нет или он не поднялся, Windows открывает простое окно на чистом Win32. Без окна программа работает на всех системах.

## Запуск и проверка

```bash
go run ./cmd/doctor --headless --suite network,previews --json report.json   # живая сеть, Mac или Linux
go run ./cmd/doctor --headless --preset contentops --json -                  # наборы одной ссылки
go test ./...                                                                # около минуты, стенд с обрывами внутри
GOOS=windows go vet ./...                                                    # код окна и системы Windows
```

Окно (команды из корня Hub):

```bash
pnpm --ignore-workspace --dir tools/connection-doctor/ui install
pnpm --ignore-workspace --dir tools/connection-doctor/ui dev      # страница в браузере на выдуманных данных: ?state=outage&report=ab_vpn, все варианты в ui/src/dev.ts
pnpm --ignore-workspace --dir tools/connection-doctor/ui build    # кладёт страницу в internal/ui/dist, её вшивает go build
cd tools/connection-doctor && go run -tags production,noawg,nofx ./cmd/doctor    # настоящее окно на Mac
```

`ui/` стоит вне pnpm-сборки Hub, у неё свой lockfile. Отчёт рисует общий `ReportView`: `scripts/sync-report.mjs` перед каждой сборкой копирует `packages/ui/src/console/report` в `ui/src/report`. Версия `@wailsio/runtime` в `ui/package.json` должна совпадать с `wails/v3` в `go.mod`.

Тикет без окна берётся из `CG_TICKET`, в окне из имени файла или поля «Код из ссылки».

| Набор (`--suite`) | Что проверяет |
|---|---|
| `network`, `previews` | DNS, путь, обрывы по объёму, MTU, превью ChatSpace до последнего байта |
| `session` | Дежурство, длительность задаёт `--watch 10m` |
| `ab_vpn` | Замер, включить или выключить VPN, второй замер |
| `stream`, `stream_long` | Капельный поток, тишина, скорость. До 11 МиБ, всегда в одиночку, не во время сбоя |
| `ecosystem` | Обновление ChatGoose, наши сервисы, версия Firefox, часы, память и диск |
| `contentops` | Дорога до ContentOps через наш сервер в РФ |
| `onboarding` | Всё важное для гостя и один ответ: готов компьютер или нет |
| `vpnprobe` | Живая проба наших VPN внутри программы, без подключения всей системы |
| `firefox` | Пять файлов настроек Firefox, только Windows и только после «Да» в окне |

| Пресет ссылки | Наборы |
|---|---|
| `outage` | `session` |
| `chatter` | `network`, `previews`, `stream`, `ecosystem`, затем дежурство |
| `onboarding` | `onboarding` |
| `contentops` | `network`, `contentops`, `ecosystem` |
| `vpn` | `ab_vpn`. Если в тикете есть серверы, между замерами окно предложит `vpnprobe`, но запустит только по кнопке |

`stream_long`, `vpnprobe` и `firefox` запускаются и отдельно, кнопкой «Другие проверки».

Тот же список есть в Hub (`DIAG_PRESET_SUITES`), их сверяет `TestPresetsMatchHub`. Код, вставленный в окно, тоже запускает свой пресет: дежурство по умолчанию уступает ему, но сначала дослеживает начавшийся обрыв.

Сборка для Windows, сначала страница окна:

```bash
./winres.sh 1.0.0    # иконка, манифест, версия; готовый .syso лежит в репозитории
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -buildvcs=false -tags "production,noawg,nofx" \
  -ldflags "-H=windowsgui -X main.version=1.0.0 -X main.edgeIPv4=198.51.100.10" ./cmd/doctor
```

Для Mac: `EDGE=198.51.100.10 TAGS=production,noawg,nofx ./macapp.sh 1.1.0 /tmp/doctor-mac.zip`, только на Маке.

Теги включают части по версиям. Каждая новая часть добавляет риск с антивирусом, поэтому идёт отдельным выпуском. Что собрать, `doctor-release.yml` решает по номеру версии сам:

| Версия | Теги | Что добавилось |
|---|---|---|
| `v0.*` | `nowebview,noawg,nofx` | Простое окно Win32, без Wails |
| `v1.0` | `production,noawg,nofx` | Окно на Wails. Рядом выходит `-basic.exe`, то же с простым окном (`nowebview` вместо `production`) |
| `v1.1` | те же | Программа для Mac |
| `v1.2` | `production,nofx` | `vpnprobe` и `vpn-responder`. Сначала нужны ответчики на серверах |
| `v1.3` | `production` | `firefox` |

## Ответчик для пробы VPN

`cmd/vpn-responder` стоит на сервере рядом с боевым VPN и отвечает только самому себе: эхо, 256 КиБ и сводка о здоровье боевого VPN. Дальше него из туннеля хода нет. Ключи гостей живут час и считаются из общего с Hub секрета (`internal/awg/slots.go`).

```bash
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags "-s -w" -o vpn-responder ./cmd/vpn-responder
go build -tags isolationtest -o doctor-isolation ./cmd/doctor    # потом: ./doctor-isolation --isolation-test --node ИМЯ --mode awg31
```

Скрипты установки и отката лежат в закрытом репозитории `family-vpn`, папка `probe/`. Адресов серверов здесь нет. Проверка изоляции выходит с кодом 0, если доказано, что хода нет, 1 при утечке, 2 если туннель не поднялся. В сборки для людей она не входит.

## Выпуск

1. Тег `doctor-vX.Y.Z` на коммите из main запускает `.github/workflows/doctor-release.yml`. Нужна переменная репозитория `DOCTOR_EDGE_IPV4`.
2. `DOCTOR_SSH=root@СЕРВЕР scripts/doctor-publish.sh X.Y.Z` с Мака. Репетиция без выкладки: `--dry-run`. Если выкладка оборвалась, запустите её ещё раз.

## Где что

| Папка | Что там |
|---|---|
| `internal/targets` | Все адреса, куда программа ходит. IP и сети только в `addresses.go` |
| `internal/engine` | Запуск проверок, сборка отчёта |
| `internal/checks/*` | Наборы. Выводы считает чистая функция `Judge`, у неё табличный тест |
| `internal/platform` | Всё, что спрашиваем у системы |
| `internal/awg` | Туннель внутри программы и ключи на час. Боевой VPN и адаптеры системы не трогает |
| `internal/checks/firefox/gate.go` | Единственное место, где открываются файлы Firefox |
| `internal/wire` | Отчёт, вырезание секретов, тикет, очередь, отправка |
| `internal/app` | Пресеты, кнопки, тексты окна, поиск новой версии |
| `internal/ui` | Окна. `bridge.go`: всё, о чём страница может попросить программу |
| `ui` | Страница окна: React и Vite |
| `internal/testbed` | Стенд: TLS-серверы с обрывом на заданном байте. В программу не попадает |
| `testdata` | Образцы отчётов для схемы Hub. Обновить, около 3 минут: `go test ./internal/app ./internal/checks/vpnprobe ./internal/checks/firefox -run Samples -update` |

Новая проверка: одно значение `engine.Check` и одна строка в списке набора. Hub менять не нужно.

## Договор с Hub

Схема отчёта: `connectivityReportV1Schema` в `packages/contracts/src/routes-connectivity.ts`. Здесь ей отвечают `internal/wire/envelope.go` и пределы в начале `sanitize.go`. Меняется схема, меняются оба файла и образцы в `testdata`.

- Конец обрыва превью (`closed`) несёт свежие замеры, а выводы из начала помечены «В начале обрыва»: по ним Hub показывает, что это был за сбой.
- Главный вывод стоит первым: Hub берёт из него код для списка.
- Hub отклоняет отчёт с ключом WireGuard, тикетом или адресом медиа `ompcdn.com`. Doctor вырезает их сам, поэтому в текстах пишем имя файла без адреса.
- Тело уходит с отступами и переносами `\r\n`. SHA-256 Hub считает по этим же байтам, они же на экране и в сохранённом файле.
- `POST /api/v1/diag/session` уходит с телом `{}`.

## Грабли

- Wails сам выключает SmartScreen внутри WebView2 (`--disable-features=msSmartScreenProtection`) и настройки против этого не даёт. Мы дописываем такой же ключ последним, см. `host_wails.go`. Проверить по командной строке `msedgewebview2.exe`.
- Номер иконки в `winres.json` равен 3: Wails ищет её только под этим числом.
- Адрес страницы загрузки содержит тикет целиком, поэтому в страницу окна он не попадает: браузер открывает Go.
- Репозиторий публичный. `internal/guard_test.go` не пропустит IP вне списка, слушающие сокеты, запуск программ и имена файлов с паролями.
- `net/http` молча повторяет GET на новом соединении, когда старое умерло. Набор превью сверяет `GotConnInfo.Conn`, иначе обрыв выглядел бы успехом.
- Предел фильтра считается на соединение: один файл 24 КБ проходит, второй по тому же соединению нет.
- На Mac запись DNS `HTTPS` спрашиваем через `DNSServiceQueryRecord`: прямой пакет к роутеру вызывает вопрос про «Локальную сеть». Без cgo проверка пропускается.
- Имя файла `windows.go` не ограничивает систему, нужен `//go:build`.
- `healthz` ContentOps спрашиваем одним запросом: каждый его ответ сам дёргает соседние сервисы. Циклом нельзя.
- `amneziawg-go` запоминает отступы пакетов до того, как получит настройки, и теряет первый пакет. `awg.Prime` держит устройство, пока настройки не загружены.
- `go test -race` на Mac с Apple Silicon: у gVisor там своя ошибка, поэтому тесты туннеля идут по одному (`testbed.Parallel`). На обычные сборки не влияет.
- `IPAddressDeny` в `.service` не действует на сокет, который открыл systemd. Запрет стоит в `.socket`.
