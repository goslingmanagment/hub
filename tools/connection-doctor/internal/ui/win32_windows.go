package ui

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	comdlg32 = windows.NewLazySystemDLL("comdlg32.dll")

	procAppendMenu                 = user32.NewProc("AppendMenuW")
	procCreatePopupMenu            = user32.NewProc("CreatePopupMenu")
	procCreateWindow               = user32.NewProc("CreateWindowExW")
	procDefWindowProc              = user32.NewProc("DefWindowProcW")
	procDestroyMenu                = user32.NewProc("DestroyMenu")
	procDestroyWindow              = user32.NewProc("DestroyWindow")
	procDispatchMessage            = user32.NewProc("DispatchMessageW")
	procEnableWindow               = user32.NewProc("EnableWindow")
	procFindWindowEx               = user32.NewProc("FindWindowExW")
	procGetClientRect              = user32.NewProc("GetClientRect")
	procGetDC                      = user32.NewProc("GetDC")
	procGetDpiForWindow            = user32.NewProc("GetDpiForWindow")
	procGetFocus                   = user32.NewProc("GetFocus")
	procGetMessage                 = user32.NewProc("GetMessageW")
	procGetSysColorBrush           = user32.NewProc("GetSysColorBrush")
	procGetSystemMetrics           = user32.NewProc("GetSystemMetrics")
	procGetWindowRect              = user32.NewProc("GetWindowRect")
	procGetWindowText              = user32.NewProc("GetWindowTextW")
	procGetWindowTextLength        = user32.NewProc("GetWindowTextLengthW")
	procInvalidateRect             = user32.NewProc("InvalidateRect")
	procIsDialogMessage            = user32.NewProc("IsDialogMessageW")
	procIsIconic                   = user32.NewProc("IsIconic")
	procIsWindowEnabled            = user32.NewProc("IsWindowEnabled")
	procIsWindowVisible            = user32.NewProc("IsWindowVisible")
	procLoadCursor                 = user32.NewProc("LoadCursorW")
	procLoadImage                  = user32.NewProc("LoadImageW")
	procMoveWindow                 = user32.NewProc("MoveWindow")
	procPostMessage                = user32.NewProc("PostMessageW")
	procPostQuitMessage            = user32.NewProc("PostQuitMessage")
	procRegisterClass              = user32.NewProc("RegisterClassExW")
	procReleaseDC                  = user32.NewProc("ReleaseDC")
	procSendMessage                = user32.NewProc("SendMessageW")
	procSetFocus                   = user32.NewProc("SetFocus")
	procSetForegroundWindow        = user32.NewProc("SetForegroundWindow")
	procSetTimer                   = user32.NewProc("SetTimer")
	procSetWindowPos               = user32.NewProc("SetWindowPos")
	procSetWindowText              = user32.NewProc("SetWindowTextW")
	procShowWindow                 = user32.NewProc("ShowWindow")
	procSystemParametersInfoForDpi = user32.NewProc("SystemParametersInfoForDpi")
	procTrackPopupMenu             = user32.NewProc("TrackPopupMenu")
	procTranslateMessage           = user32.NewProc("TranslateMessage")
	procOpenClipboard              = user32.NewProc("OpenClipboard")
	procEmptyClipboard             = user32.NewProc("EmptyClipboard")
	procSetClipboardData           = user32.NewProc("SetClipboardData")
	procCloseClipboard             = user32.NewProc("CloseClipboard")

	procCreateFontIndirect = gdi32.NewProc("CreateFontIndirectW")
	procDeleteObject       = gdi32.NewProc("DeleteObject")
	procGetTextExtent      = gdi32.NewProc("GetTextExtentPoint32W")
	procSelectObject       = gdi32.NewProc("SelectObject")
	procSetBkMode          = gdi32.NewProc("SetBkMode")

	procGetModuleHandle = kernel32.NewProc("GetModuleHandleW")
	procGlobalAlloc     = kernel32.NewProc("GlobalAlloc")
	procGlobalFree      = kernel32.NewProc("GlobalFree")
	procGlobalLock      = kernel32.NewProc("GlobalLock")
	procGlobalUnlock    = kernel32.NewProc("GlobalUnlock")

	procGetSaveFileName = comdlg32.NewProc("GetSaveFileNameW")
)

const (
	wsOverlappedWindow = 0x00CF0000
	wsClipChildren     = 0x02000000
	wsChild            = 0x40000000
	wsVisible          = 0x10000000
	wsTabStop          = 0x00010000
	wsBorder           = 0x00800000
	wsVScroll          = 0x00200000
	esMultiline        = 0x0004
	esAutoVScroll      = 0x0040
	esAutoHScroll      = 0x0080
	esReadOnly         = 0x0800
	ssNoPrefix         = 0x0080
	ssEndEllipsis      = 0x4000

	wmDestroy        = 0x0002
	wmSize           = 0x0005
	wmSetRedraw      = 0x000B
	wmClose          = 0x0010
	wmGetMinMaxInfo  = 0x0024
	wmSetFont        = 0x0030
	wmKeyDown        = 0x0100
	wmCommand        = 0x0111
	wmTimer          = 0x0113
	wmCtlColorStatic = 0x0138
	wmDpiChanged     = 0x02E0
	wmPaste          = 0x0302
	wmRefresh        = 0x8000 + 1 // WM_APP + 1

	emLineScroll          = 0x00B6
	emSetLimitText        = 0x00C5
	emGetFirstVisibleLine = 0x00CE
	enChange              = 0x0300

	swHide        = 0
	swShow        = 5
	swRestore     = 9
	swpNoMove     = 0x0002
	swpNoZOrder   = 0x0004
	swpNoActivate = 0x0010

	idOK                   = 1
	vkEscape               = 0x1B
	idcArrow               = 32512
	iconID                 = 3 // in cmd/doctor/winres/winres.json; Wails looks for the same number
	imageIcon              = 1
	smCxIcon               = 11
	smCxSmIcon             = 49
	colorWindow            = 5
	transparent            = 1
	spiGetNonClientMetrics = 0x0029
	cfUnicodeText          = 13
	gmemMoveable           = 0x0002

	mfGrayed     = 0x0001
	tpmNoNotify  = 0x0080
	tpmReturnCmd = 0x0100

	ofnOverwritePrompt = 0x00000002
	ofnNoChangeDir     = 0x00000008
	ofnPathMustExist   = 0x00000800
	ofnExplorer        = 0x00080000
)

// CW_USEDEFAULT is 0x80000000 as a signed int.
const cwUseDefault = ^uintptr(0x7fffffff)

type (
	point struct{ X, Y int32 }
	rect  struct{ Left, Top, Right, Bottom int32 }

	msg struct {
		Hwnd    uintptr
		Message uint32
		WParam  uintptr
		LParam  uintptr
		Time    uint32
		Pt      point
		Private uint32
	}

	wndClass struct {
		Size       uint32
		Style      uint32
		Proc       uintptr
		ClsExtra   int32
		WndExtra   int32
		Instance   uintptr
		Icon       uintptr
		Cursor     uintptr
		Background uintptr
		MenuName   *uint16
		ClassName  *uint16
		IconSm     uintptr
	}

	minMaxInfo struct{ Reserved, MaxSize, MaxPosition, MinTrack, MaxTrack point }

	logFont struct {
		Height, Width, Escapement, Orientation, Weight int32
		Italic, Underline, StrikeOut, CharSet          byte
		OutPrecision, ClipPrecision, Quality, Pitch    byte
		Face                                           [32]uint16
	}

	nonClientMetrics struct {
		Size                                                                uint32
		BorderWidth, ScrollWidth, ScrollHeight, CaptionWidth, CaptionHeight int32
		CaptionFont                                                         logFont
		SmCaptionWidth, SmCaptionHeight                                     int32
		SmCaptionFont                                                       logFont
		MenuWidth, MenuHeight                                               int32
		MenuFont, StatusFont, MessageFont                                   logFont
		PaddedBorderWidth                                                   int32
	}

	openFileName struct {
		Size           uint32
		Owner          uintptr
		Instance       uintptr
		Filter         *uint16
		CustomFilter   *uint16
		MaxCustFilter  uint32
		FilterIndex    uint32
		File           *uint16
		MaxFile        uint32
		FileTitle      *uint16
		MaxFileTitle   uint32
		InitialDir     *uint16
		Title          *uint16
		Flags          uint32
		FileOffset     uint16
		FileExtension  uint16
		DefExt         *uint16
		CustData       uintptr
		Hook           uintptr
		TemplateName   *uint16
		Reserved       uintptr
		ReservedNumber uint32
		FlagsEx        uint32
	}
)

// utf16 converts text for Windows. Our own texts never contain NUL.
func utf16(s string) *uint16 {
	p, err := windows.UTF16PtrFromString(s)
	if err != nil {
		return new(uint16)
	}
	return p
}

func send(h uintptr, message uint32, wParam, lParam uintptr) uintptr {
	r, _, _ := procSendMessage.Call(h, uintptr(message), wParam, lParam)
	return r
}

func getText(h uintptr) string {
	n, _, _ := procGetWindowTextLength.Call(h)
	b := make([]uint16, n+1)
	procGetWindowText.Call(h, uintptr(unsafe.Pointer(&b[0])), uintptr(len(b)))
	return windows.UTF16ToString(b)
}

// setText changes a caption only when it differs, so nothing flickers.
func setText(h uintptr, s string) bool {
	if getText(h) == s {
		return false
	}
	procSetWindowText.Call(h, uintptr(unsafe.Pointer(utf16(s))))
	return true
}

func enable(h uintptr, on bool) {
	is, _, _ := procIsWindowEnabled.Call(h)
	if (is != 0) == on {
		return
	}
	v := uintptr(0)
	if on {
		v = 1
	}
	procEnableWindow.Call(h, v)
}

func messageBox(owner uintptr, text string, style uint32) int32 {
	r, _ := windows.MessageBox(windows.HWND(owner), utf16(text), utf16("ChatGoose Doctor"), style)
	return r
}

func ask(owner uintptr, text string) bool {
	const yes = 6
	return messageBox(owner, text, windows.MB_YESNO|windows.MB_ICONQUESTION) == yes
}

// choose shows a menu under a button and returns the index of the chosen line, or
// -1. While the menu is open Windows keeps delivering messages to the window.
func choose(owner, button uintptr, lines []string, on func(int) bool) int {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return -1
	}
	defer procDestroyMenu.Call(menu)
	for i, text := range lines {
		flags := uintptr(0)
		if !on(i) {
			flags = mfGrayed
		}
		procAppendMenu.Call(menu, flags, uintptr(i+1), uintptr(unsafe.Pointer(utf16(text))))
	}
	var r rect
	procGetWindowRect.Call(button, uintptr(unsafe.Pointer(&r)))
	id, _, _ := procTrackPopupMenu.Call(menu, tpmReturnCmd|tpmNoNotify, uintptr(r.Left), uintptr(r.Bottom), 0, owner, 0)
	return int(int32(id)) - 1
}

// openURL shows a page in the browser of the system without starting anything ourselves.
func openURL(url string) error {
	return windows.ShellExecute(0, utf16("open"), utf16(url), nil, nil, windows.SW_SHOWNORMAL)
}

func setClipboard(owner uintptr, text string) bool {
	s, err := windows.UTF16FromString(text)
	if err != nil {
		return false
	}
	if ok, _, _ := procOpenClipboard.Call(owner); ok == 0 {
		return false
	}
	defer procCloseClipboard.Call()
	procEmptyClipboard.Call()
	h, _, _ := procGlobalAlloc.Call(gmemMoveable, uintptr(len(s)*2))
	if h == 0 {
		return false
	}
	p, _, _ := procGlobalLock.Call(h)
	if p == 0 {
		procGlobalFree.Call(h)
		return false
	}
	copy(unsafe.Slice(*(**uint16)(unsafe.Pointer(&p)), len(s)), s)
	procGlobalUnlock.Call(h)
	if ok, _, _ := procSetClipboardData.Call(cfUnicodeText, h); ok == 0 {
		procGlobalFree.Call(h)
		return false
	}
	return true // the clipboard owns the memory now
}

// Sizes from the Windows SDK for x64. A wrong layout would corrupt memory, so it
// does not compile.
var (
	_ [48]byte  = [unsafe.Sizeof(msg{})]byte{}
	_ [80]byte  = [unsafe.Sizeof(wndClass{})]byte{}
	_ [92]byte  = [unsafe.Sizeof(logFont{})]byte{}
	_ [504]byte = [unsafe.Sizeof(nonClientMetrics{})]byte{}
	_ [152]byte = [unsafe.Sizeof(openFileName{})]byte{}
	_ [40]byte  = [unsafe.Sizeof(minMaxInfo{})]byte{}
)
