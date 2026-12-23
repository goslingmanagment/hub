package ui

import (
	"context"
	"fmt"
	"os"
	"runtime"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"connection-doctor/internal/app"
)

const (
	className    = "ChatGooseDoctor"
	webClassName = "ChatGooseDoctorWeb" // the window of host_wails.go
)

const (
	idCheck = 100 + iota
	idFault
	idVPN
	idMore
	idJSON
	idCopy
	idSave
	idCode
	idPaste
	idUpdate
	idReports
	idTunnel
)

// basic is the only window of v0.1 and the fallback of later versions: standard
// controls, one thread, no child processes.
type basic struct {
	app    *app.App
	hwnd   uintptr
	dpi    int32
	fonts  struct{ text, status, mono uintptr }
	ctl    map[int]uintptr // by control id
	status uintptr
	note   uintptr
	body   uintptr
	sent   uintptr
	label  uintptr // caption of the code field

	json    bool   // the text box shows the report instead of the journal
	picked  string // ID of the report a person has chosen or opened; empty: the newest
	onShow  string // ID of the one the buttons work with, as of the last refresh
	shown   string // text now in the box
	flash   string // short confirmation instead of the note
	flashTo time.Time
	posted  atomic.Bool
}

// The window procedure gets no context pointer, and there is only one window.
var current *basic

// Basic shows the window and returns the exit code when it is closed.
func Basic(c app.Config) int {
	release, first := c.Platform.Lock()
	defer release()
	if !first {
		return alreadyRunning()
	}
	return basicWindow(c)
}

// alreadyRunning raises the window of the first copy, whichever of the two it is.
func alreadyRunning() int {
	for _, class := range []string{className, webClassName} {
		// Wails keeps one more window of the same class, which nobody ever sees.
		for h := uintptr(0); ; {
			h, _, _ = procFindWindowEx.Call(0, h, uintptr(unsafe.Pointer(utf16(class))), 0)
			if h == 0 {
				break
			}
			if on, _, _ := procIsWindowVisible.Call(h); on != 0 {
				if small, _, _ := procIsIconic.Call(h); small != 0 {
					procShowWindow.Call(h, swRestore)
				}
				procSetForegroundWindow.Call(h)
				return 0
			}
		}
	}
	messageBox(0, app.AlreadyRunning, windows.MB_ICONINFORMATION)
	return 0
}

func basicWindow(c app.Config) int {
	runtime.LockOSThread()
	c.UI = "win32"
	w := &basic{app: app.New(c), dpi: 96, ctl: map[int]uintptr{}}
	current = w
	if !w.create() {
		messageBox(0, app.NoWindow, windows.MB_ICONERROR)
		return 1
	}
	ctx, cancel := context.WithCancel(context.Background())
	w.app.Changed = w.changed
	w.app.Start(ctx, true)
	w.refresh()
	procShowWindow.Call(w.hwnd, swShow)
	procSetFocus.Call(w.ctl[idCheck])
	w.loop()

	// Closing the window stops everything: sockets, subscriptions and timers.
	cancel()
	stopped := make(chan struct{})
	go func() { w.app.Wait(); close(stopped) }()
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
	}
	return 0
}

// changed may be called from any goroutine. Many changes make one message.
func (w *basic) changed() {
	if w.posted.CompareAndSwap(false, true) {
		procPostMessage.Call(w.hwnd, wmRefresh, 0, 0)
	}
}

func (w *basic) create() bool {
	inst, _, _ := procGetModuleHandle.Call(0)
	icon := func(metric uintptr) uintptr {
		size, _, _ := procGetSystemMetrics.Call(metric)
		h, _, _ := procLoadImage.Call(inst, iconID, imageIcon, size, size, 0)
		return h
	}
	cursor, _, _ := procLoadCursor.Call(0, idcArrow)
	class := wndClass{
		Proc: windows.NewCallback(windowProc), Instance: inst, Icon: icon(smCxIcon), IconSm: icon(smCxSmIcon),
		Cursor: cursor, Background: colorWindow + 1, ClassName: utf16(className),
	}
	class.Size = uint32(unsafe.Sizeof(class))
	if r, _, _ := procRegisterClass.Call(uintptr(unsafe.Pointer(&class))); r == 0 {
		return false
	}
	title := w.app.View().Title()
	w.hwnd, _, _ = procCreateWindow.Call(0, uintptr(unsafe.Pointer(class.ClassName)), uintptr(unsafe.Pointer(utf16(title))),
		wsOverlappedWindow|wsClipChildren, cwUseDefault, cwUseDefault, 760, 560, 0, 0, inst, 0)
	if w.hwnd == 0 {
		return false
	}
	if d, _, _ := procGetDpiForWindow.Call(w.hwnd); d != 0 {
		w.dpi = int32(d)
	}
	button := func(id int, text string) {
		w.ctl[id] = w.child("BUTTON", text, wsTabStop, id)
	}
	w.status = w.child("STATIC", "", ssNoPrefix, 0)
	button(idCheck, "Проверить сейчас")
	button(idFault, "Сбой сейчас")
	button(idTunnel, "")
	button(idVPN, w.app.View().WizardButton())
	button(idMore, "Другие проверки")
	w.note = w.child("STATIC", "", ssNoPrefix, 0)
	w.body = w.child("EDIT", "", wsTabStop|wsBorder|wsVScroll|esMultiline|esReadOnly|esAutoVScroll, 0)
	send(w.body, emSetLimitText, 0, 0)
	w.sent = w.child("STATIC", "", ssNoPrefix|ssEndEllipsis, 0)
	button(idReports, reportsButton(app.View{}))
	button(idJSON, "Показать JSON")
	button(idCopy, "Скопировать")
	button(idSave, "Сохранить .json")
	button(idUpdate, "")
	w.label = w.child("STATIC", "Код из ссылки", ssNoPrefix, 0)
	w.ctl[idCode] = w.child("EDIT", "", wsTabStop|wsBorder|esAutoHScroll, idCode)
	button(idPaste, "Вставить")
	procSetWindowPos.Call(w.hwnd, 0, 0, 0, uintptr(w.px(760)), uintptr(w.px(560)), swpNoMove|swpNoZOrder|swpNoActivate)
	w.loadFonts()
	w.layout()
	procSetTimer.Call(w.hwnd, 1, 1000, 0)
	return true
}

func (w *basic) child(class, text string, style uintptr, id int) uintptr {
	h, _, _ := procCreateWindow.Call(0, uintptr(unsafe.Pointer(utf16(class))), uintptr(unsafe.Pointer(utf16(text))),
		wsChild|wsVisible|style, 0, 0, 10, 10, w.hwnd, uintptr(id), 0, 0)
	return h
}

func (w *basic) px(n int32) int32 { return n * w.dpi / 96 }

func (w *basic) loadFonts() {
	m := nonClientMetrics{}
	m.Size = uint32(unsafe.Sizeof(m))
	procSystemParametersInfoForDpi.Call(spiGetNonClientMetrics, uintptr(m.Size), uintptr(unsafe.Pointer(&m)), 0, uintptr(w.dpi))
	old := w.fonts
	font := func(f logFont) uintptr {
		h, _, _ := procCreateFontIndirect.Call(uintptr(unsafe.Pointer(&f)))
		return h
	}
	w.fonts.text = font(m.MessageFont)
	big := m.MessageFont
	big.Height, big.Weight = big.Height*4/3, 600
	w.fonts.status = font(big)
	mono := m.MessageFont
	mono.Face = [32]uint16{}
	copy(mono.Face[:31], windows.StringToUTF16("Consolas"))
	w.fonts.mono = font(mono)
	for _, h := range w.ctl {
		send(h, wmSetFont, w.fonts.text, 1)
	}
	for _, h := range []uintptr{w.note, w.sent, w.label} {
		send(h, wmSetFont, w.fonts.text, 1)
	}
	send(w.status, wmSetFont, w.fonts.status, 1)
	w.setBodyFont()
	for _, h := range []uintptr{old.text, old.status, old.mono} {
		if h != 0 {
			procDeleteObject.Call(h)
		}
	}
}

func (w *basic) setBodyFont() {
	f := w.fonts.text
	if w.json {
		f = w.fonts.mono
	}
	send(w.body, wmSetFont, f, 1)
}

// textWidth measures a caption in the ordinary font.
func (w *basic) textWidth(h uintptr) int32 {
	dc, _, _ := procGetDC.Call(h)
	defer procReleaseDC.Call(h, dc)
	prev, _, _ := procSelectObject.Call(dc, w.fonts.text)
	defer procSelectObject.Call(dc, prev)
	s := windows.StringToUTF16(getText(h))
	var size struct{ W, H int32 }
	procGetTextExtent.Call(dc, uintptr(unsafe.Pointer(&s[0])), uintptr(len(s)-1), uintptr(unsafe.Pointer(&size)))
	return size.W
}

func (w *basic) layout() {
	var r rect
	procGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&r)))
	var (
		m      = w.px(16)
		gap    = w.px(8)
		rowH   = w.px(30)
		lineH  = w.px(20)
		right  = r.Right - m
		bottom = r.Bottom - m
		y      = m
	)
	move := func(h uintptr, x, y, cx, cy int32) {
		procMoveWindow.Call(h, uintptr(x), uintptr(y), uintptr(max(cx, 0)), uintptr(max(cy, 0)), 1)
	}
	row := func(x, y int32, ids ...int) int32 {
		for _, id := range ids {
			cx := w.textWidth(w.ctl[id]) + w.px(28)
			move(w.ctl[id], x, y, cx, rowH)
			x += cx + gap
		}
		return x
	}
	move(w.status, m, y, right-m, w.px(48))
	y += w.px(48) + gap
	v := w.app.View()
	visible := func(id int, on bool) {
		show := uintptr(swHide)
		if on {
			show = swShow
		}
		procShowWindow.Call(w.ctl[id], show)
	}
	// The narrowest window has room for four buttons.
	offer := v.TunnelButton() != ""
	visible(idTunnel, offer)
	visible(idMore, !offer)
	if offer {
		row(m, y, idCheck, idFault, idTunnel, idVPN)
	} else {
		row(m, y, idCheck, idFault, idVPN, idMore)
	}
	y += rowH + w.px(12)
	noteH := lineH
	if w.json {
		noteH = 3 * lineH
	}
	move(w.note, m, y, right-m, noteH)
	y += noteH + w.px(4)

	yButtons := bottom - rowH
	yCode := yButtons - rowH - gap
	ySent := yButtons - lineH - gap
	code := w.app.View().AsksForCode()
	if code {
		ySent = yCode - lineH - gap
		x := m + w.textWidth(w.label) + gap
		move(w.label, m, yCode+(rowH-lineH)/2+w.px(2), x-m, lineH)
		field := w.px(230)
		move(w.ctl[idCode], x, yCode+w.px(2), field, rowH-w.px(4))
		row(x+field+gap, yCode, idPaste)
	}
	for _, h := range []uintptr{w.label, w.ctl[idCode], w.ctl[idPaste]} {
		show := uintptr(swHide)
		if code {
			show = swShow
		}
		procShowWindow.Call(h, show)
	}
	move(w.body, m, y, right-m, ySent-gap-y)
	move(w.sent, m, ySent, right-m, lineH)
	row(m, yButtons, idReports, idJSON, idCopy, idSave, idUpdate)
	visible(idUpdate, v.UpdateVersion != "")
}

func reportsButton(v app.View) string { return fmt.Sprintf("Отчёты: %d", len(v.Reports)) }

// report is the one the buttons work with: chosen, or else the newest.
func (w *basic) report(v app.View) (app.Kept, bool) {
	if k, ok := v.Report(w.picked); ok {
		return k, true
	}
	return v.Latest()
}

// refresh copies the state of the app into the controls.
func (w *basic) refresh() {
	w.posted.Store(false)
	v := w.app.View()
	setText(w.hwnd, v.Title())
	setText(w.status, v.Status(time.Now()))
	setText(w.sent, v.DeliveryLine())
	relayout := setText(w.ctl[idVPN], v.WizardButton())
	relayout = setText(w.ctl[idUpdate], v.UpdateButton()) || relayout
	relayout = setText(w.ctl[idTunnel], v.TunnelButton()) || relayout
	relayout = setText(w.ctl[idReports], reportsButton(v)) || relayout
	visible, _, _ := procIsWindowVisible.Call(w.ctl[idCode])
	if relayout || v.AsksForCode() != (visible != 0) {
		w.layout()
	}
	w.enable(idCheck, v.Busy == "")
	w.enable(idFault, !v.Fault)
	w.enable(idMore, v.Busy == "")
	w.enable(idVPN, v.Busy == "" || v.AsksToGoOn())
	k, some := w.report(v)
	w.onShow = k.ID
	for _, id := range []int{idReports, idJSON, idCopy, idSave} {
		w.enable(id, some)
	}
	note, text := "Что нашлось", v.Journal()
	if w.json {
		note, text = k.Title()+"\r\n"+k.Where(), string(k.JSON)
		if last, _ := v.Latest(); last.ID != k.ID {
			note += ". Есть отчёт новее, он в списке"
		}
		note += "\r\n" + app.About
	}
	if time.Now().Before(w.flashTo) {
		note = w.flash
	}
	setText(w.note, note)
	if text != w.shown {
		w.shown = text
		top := send(w.body, emGetFirstVisibleLine, 0, 0)
		send(w.body, wmSetRedraw, 0, 0)
		procSetWindowText.Call(w.body, uintptr(unsafe.Pointer(utf16(text))))
		send(w.body, emLineScroll, 0, top)
		send(w.body, wmSetRedraw, 1, 0)
		procInvalidateRect.Call(w.body, 0, 1)
	}
}

// enable moves the focus away from a button that turns off: a disabled control
// with the focus leaves the keyboard dead.
func (w *basic) enable(id int, on bool) {
	if f, _, _ := procGetFocus.Call(); !on && f == w.ctl[id] {
		procSetFocus.Call(w.body)
	}
	enable(w.ctl[id], on)
}

func (w *basic) say(text string) {
	w.flash, w.flashTo = text, time.Now().Add(4*time.Second)
	w.refresh()
}

func (w *basic) command(id int, event uint16) {
	v := w.app.View()
	switch id {
	case idCheck:
		w.app.CheckNow()
	case idFault:
		w.app.FaultNow()
	case idVPN:
		w.app.CompareVPN()
	case idTunnel:
		w.app.TryTunnel()
	case idReports:
		w.pick(v)
	case idMore:
		w.more()
	case idJSON:
		if !w.json { // the next report must not replace the one being read
			w.picked = w.onShow
		}
		w.showJSON(!w.json)
	case idCopy:
		// What was on the screen at the click, not what has come since.
		if k, ok := v.Report(w.onShow); !ok {
			w.say(app.NoReport)
		} else if setClipboard(w.hwnd, string(k.JSON)) {
			w.say(app.Copied)
		} else {
			w.say(app.CopyFailed)
		}
	case idSave:
		if k, ok := v.Report(w.onShow); ok {
			w.save(k)
		} else {
			w.say(app.NoReport)
		}
	case idUpdate:
		if openURL(v.UpdateURL) != nil {
			w.say(app.OpenFailed)
		}
	case idPaste:
		if getText(w.ctl[idCode]) == "" {
			send(w.ctl[idCode], wmPaste, 0, 0)
		}
		if w.app.View().AsksForCode() { // pasting may have accepted the code already
			w.useCode(true)
		}
	case idCode:
		if event == enChange {
			w.useCode(false)
		}
	case idOK: // Enter in the code field
		if f, _, _ := procGetFocus.Call(); f == w.ctl[idCode] {
			w.useCode(true)
		}
	}
}

func (w *basic) showJSON(on bool) {
	w.json = on
	caption := "Показать JSON"
	if on {
		caption = "Показать журнал"
	}
	setText(w.ctl[idJSON], caption)
	w.setBodyFont()
	w.layout()
	w.refresh()
	send(w.body, emLineScroll, 0, ^uintptr(1<<30)+1)
}

// pick lists the reports of this window, the newest on top, and shows the chosen one.
func (w *basic) pick(v app.View) {
	n := len(v.Reports)
	lines := []string{"Всегда самый новый"}
	for i := n - 1; i >= 0; i-- {
		mark := ""
		if v.Reports[i].ID == w.onShow {
			mark = "▸ "
		}
		lines = append(lines, mark+v.Reports[i].Title()+". "+v.Reports[i].Where())
	}
	switch i := choose(w.hwnd, w.ctl[idReports], lines, func(int) bool { return true }); {
	case i == 0:
		w.picked = ""
	case i > 0 && i <= n:
		w.picked = v.Reports[n-i].ID
	default:
		return
	}
	w.showJSON(true)
}

// more offers the suites that run only when somebody asks for them.
func (w *basic) more() {
	list := w.app.Extras()
	lines := make([]string, len(list))
	for i, e := range list {
		lines[i] = e.Title
	}
	i := choose(w.hwnd, w.ctl[idMore], lines, func(i int) bool { return list[i].Enabled })
	if i < 0 || i >= len(list) || list[i].Ask != "" && !ask(w.hwnd, list[i].Ask) {
		return
	}
	w.app.RunExtra(list[i].ID)
}

func (w *basic) useCode(complain bool) {
	text := getText(w.ctl[idCode])
	if text == "" {
		return
	}
	if w.app.UseTicket(text) {
		setText(w.ctl[idCode], "")
		w.say("Код принят")
	} else if complain {
		messageBox(w.hwnd, app.BadTicket, windows.MB_ICONINFORMATION)
	}
}

func (w *basic) save(k app.Kept) {
	name := make([]uint16, 1024)
	copy(name, windows.StringToUTF16(k.FileName()))
	filter := append(windows.StringToUTF16("JSON"), append(windows.StringToUTF16("*.json"), 0)...)
	o := openFileName{Owner: w.hwnd, Filter: &filter[0], File: &name[0], MaxFile: uint32(len(name)), DefExt: utf16("json"), Flags: ofnOverwritePrompt | ofnPathMustExist | ofnNoChangeDir | ofnExplorer}
	o.Size = uint32(unsafe.Sizeof(o))
	if ok, _, _ := procGetSaveFileName.Call(uintptr(unsafe.Pointer(&o))); ok == 0 {
		return
	}
	if err := os.WriteFile(windows.UTF16ToString(name), k.JSON, 0o600); err != nil {
		messageBox(w.hwnd, app.SaveFailed, windows.MB_ICONERROR)
		return
	}
	w.say(app.Saved)
}

func (w *basic) loop() {
	var m msg
	for {
		r, _, _ := procGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(r) <= 0 {
			return
		}
		// A multi-line text box closes its parent on Esc; nobody expects that here.
		if m.Message == wmKeyDown && m.WParam == vkEscape {
			continue
		}
		if ok, _, _ := procIsDialogMessage.Call(w.hwnd, uintptr(unsafe.Pointer(&m))); ok != 0 {
			continue
		}
		procTranslateMessage.Call(uintptr(unsafe.Pointer(&m)))
		procDispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
}

func windowProc(hwnd, message, wParam, lParam uintptr) uintptr {
	w := current
	if w == nil || w.hwnd != hwnd {
		r, _, _ := procDefWindowProc.Call(hwnd, message, wParam, lParam)
		return r
	}
	switch message {
	case wmRefresh, wmTimer:
		w.refresh()
		return 0
	case wmCommand:
		w.command(int(wParam&0xffff), uint16(wParam>>16))
		return 0
	case wmSize:
		w.layout()
		return 0
	case wmDpiChanged:
		w.dpi = int32(wParam & 0xffff)
		r := *(**rect)(unsafe.Pointer(&lParam))
		procSetWindowPos.Call(hwnd, 0, uintptr(r.Left), uintptr(r.Top), uintptr(r.Right-r.Left), uintptr(r.Bottom-r.Top), swpNoZOrder|swpNoActivate)
		w.loadFonts()
		w.layout()
		return 0
	case wmGetMinMaxInfo:
		i := *(**minMaxInfo)(unsafe.Pointer(&lParam))
		i.MinTrack = point{w.px(700), w.px(420)}
		return 0
	case wmCtlColorStatic:
		procSetBkMode.Call(wParam, transparent)
		b, _, _ := procGetSysColorBrush.Call(colorWindow)
		return b
	case wmClose:
		if w.app.Unsent() && !ask(hwnd, w.app.CloseQuestion()) {
			return 0
		}
		procDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		procPostQuitMessage.Call(0)
		return 0
	}
	r, _, _ := procDefWindowProc.Call(hwnd, message, wParam, lParam)
	return r
}
