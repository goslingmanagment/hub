module connection-doctor

go 1.27.0

// The page of the window: no Go there, but thousands of folders to look through.
ignore ./ui

require (
	github.com/amnezia-vpn/amneziawg-go/v3 v3.1.20260828
	github.com/wailsapp/wails/v3 v3.1.0
	golang.org/x/net v0.65.0
	golang.org/x/sys v0.51.0
)

require (
	github.com/coder/websocket v1.8.14 // indirect
	github.com/ebitengine/purego v0.11.1 // indirect
	github.com/go-ole/go-ole v1.3.0 // indirect
	github.com/godbus/dbus/v5 v5.2.2 // indirect
	github.com/google/btree v1.1.3 // indirect
	golang.org/x/crypto v0.61.0 // indirect
	golang.org/x/term v0.49.0 // indirect
	golang.org/x/time v0.9.0 // indirect
	golang.zx2c4.com/wintun v0.0.0-20230126152724-0fa3db229ce2 // indirect
	gvisor.dev/gvisor v0.0.0-20231202080848-1f7806d17489 // indirect
)

replace golang.zx2c4.com/wintun => ./third_party/wintun-stub
