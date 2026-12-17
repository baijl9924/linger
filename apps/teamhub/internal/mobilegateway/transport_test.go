package mobilegateway

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestDirectURLsFromAddrs(t *testing.T) {
	t.Parallel()

	toIPNet := func(cidr string) net.Addr {
		t.Helper()
		ip, network, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatalf("parse cidr %q: %v", cidr, err)
		}
		return &net.IPNet{IP: ip, Mask: network.Mask}
	}

	addrs := []net.Addr{
		toIPNet("127.0.0.1/8"),
		toIPNet("169.254.10.2/16"),
		toIPNet("100.63.255.255/32"),
		toIPNet("100.128.0.0/32"),
		toIPNet("100.88.12.34/32"),
		toIPNet("100.64.0.1/10"),
		toIPNet("100.127.255.254/10"),
		toIPNet("192.168.1.20/24"),
		toIPNet("10.0.0.5/8"),
		toIPNet("192.168.1.20/24"),
		toIPNet("8.8.8.8/32"),
		toIPNet("fd7a:115c:a1e0::1/128"),
		&net.TCPAddr{IP: net.ParseIP("192.168.1.99"), Port: 80},
	}

	got := directURLsFromAddrs(addrs, 39081)
	want := []string{
		"ws://192.168.1.20:39081",
		"ws://10.0.0.5:39081",
		"ws://100.88.12.34:39081",
		"ws://100.64.0.1:39081",
		"ws://100.127.255.254:39081",
	}
	if !slices.Equal(got, want) {
		t.Fatalf("directURLsFromAddrs() = %v, want %v", got, want)
	}

	if empty := directURLsFromAddrs(nil, 39081); empty == nil || len(empty) != 0 {
		t.Fatalf("directURLsFromAddrs(nil) = %#v, want non-nil empty slice", empty)
	}
}

func TestClassifyDirectAddresses(t *testing.T) {
	t.Parallel()

	lan, tailscale := classifyDirectAddresses([]string{
		"ws://192.168.1.20:39081",
		"ws://10.0.0.5:39081",
		"ws://192.168.1.20:39082",
		"ws://100.88.12.34:39081",
		"ws://100.64.0.1:39081",
		"ws://100.127.255.254:39081",
		"ws://100.63.255.255:39081",
		"ws://100.128.0.0:39081",
		"ws://8.8.8.8:39081",
		"ws://[fd7a:115c:a1e0::1]:39081",
		"not a url",
	})

	wantLAN := []string{"192.168.1.20", "10.0.0.5"}
	wantTailscale := []string{"100.88.12.34", "100.64.0.1", "100.127.255.254"}
	if !slices.Equal(lan, wantLAN) {
		t.Fatalf("lan = %v, want %v", lan, wantLAN)
	}
	if !slices.Equal(tailscale, wantTailscale) {
		t.Fatalf("tailscale = %v, want %v", tailscale, wantTailscale)
	}

	emptyLAN, emptyTailscale := classifyDirectAddresses(nil)
	if emptyLAN == nil || len(emptyLAN) != 0 || emptyTailscale == nil || len(emptyTailscale) != 0 {
		t.Fatalf("classifyDirectAddresses(nil) = (%#v, %#v), want non-nil empty slices", emptyLAN, emptyTailscale)
	}
}

func TestCheckRelayDialAddressEnforcesPublicOnly(t *testing.T) {
	t.Parallel()

	for _, addr := range []string{
		"127.0.0.1:7787",
		"[::1]:7787",
		"10.0.0.8:7787",
		"192.168.1.20:7787",
		"100.64.0.1:7787",
		"[::ffff:100.101.2.3]:7787",
	} {
		if err := checkRelayDialAddress(addr, true); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, true) = %v, want errRelayAddress", addr, err)
		}
		if err := checkRelayDialAddress(addr, false); err != nil {
			t.Errorf("checkRelayDialAddress(%q, false) = %v, want nil", addr, err)
		}
	}
	for _, addr := range []string{"169.254.169.254:80", "0.0.0.0:7787", "224.0.0.1:7787"} {
		if err := checkRelayDialAddress(addr, false); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, false) = %v, want errRelayAddress", addr, err)
		}
		if err := checkRelayDialAddress(addr, true); !errors.Is(err, errRelayAddress) {
			t.Errorf("checkRelayDialAddress(%q, true) = %v, want errRelayAddress", addr, err)
		}
	}
	if err := checkRelayDialAddress("120.26.232.218:7787", true); err != nil {
		t.Errorf("public address rejected: %v", err)
	}
}

func TestGatewaySetRelaysConcurrentWithShutdown(t *testing.T) {
	t.Parallel()

	key, err := NewStaticKey(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	gw := New(Config{Key: key, ComputerName: "Test"}, http.NotFoundHandler(), nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())

	var runDone sync.WaitGroup
	runDone.Add(1)
	go func() {
		defer runDone.Done()
		gw.Run(ctx)
	}()

	stopWriters := make(chan struct{})
	var writers sync.WaitGroup
	writers.Add(1)
	go func() {
		defer writers.Done()
		for i := 0; ; i++ {
			select {
			case <-stopWriters:
				return
			default:
				if i%2 == 0 {
					gw.SetRelays([]Relay{{ID: "r1", URL: "ws://127.0.0.1:1", Label: "Closed"}})
				} else {
					gw.SetRelays(nil)
				}
			}
		}
	}()

	time.Sleep(15 * time.Millisecond)
	cancel()
	runDone.Wait()
	close(stopWriters)
	writers.Wait()
}

type fakeRelayServer struct {
	server   *httptest.Server
	control  chan *websocket.Conn
	dataConn chan fakeRelayData
	upgrader websocket.Upgrader
}

type fakeRelayData struct {
	id   string
	conn *websocket.Conn
}

func newFakeRelayServer(t *testing.T) *fakeRelayServer {
	t.Helper()
	r := &fakeRelayServer{
		control:  make(chan *websocket.Conn, 1),
		dataConn: make(chan fakeRelayData, maxRelayDataSockets+4),
		upgrader: websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/host", func(w http.ResponseWriter, req *http.Request) {
		conn, err := r.upgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		relayPub := make([]byte, 32)
		relayPub[0] = 9
		nonce := make([]byte, 16)
		nonce[0] = 7
		_ = conn.WriteJSON(relayMessage{
			Type:     "challenge",
			RelayKey: base64.RawURLEncoding.EncodeToString(relayPub),
			Nonce:    base64.RawURLEncoding.EncodeToString(nonce),
		})
		var hello relayMessage
		if err := conn.ReadJSON(&hello); err != nil {
			_ = conn.Close()
			return
		}
		_ = conn.WriteJSON(relayMessage{Type: "ready"})
		r.control <- conn
	})
	mux.HandleFunc("GET /v1/host/data/{conn}", func(w http.ResponseWriter, req *http.Request) {
		conn, err := r.upgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		r.dataConn <- fakeRelayData{id: req.PathValue("conn"), conn: conn}
	})
	r.server = httptest.NewServer(mux)
	t.Cleanup(r.server.Close)
	return r
}

func (r *fakeRelayServer) wsURL() string {
	return "ws" + strings.TrimPrefix(r.server.URL, "http")
}

type logHookHandler struct {
	slog.Handler
	onRecord func(slog.Record)
}

func (h logHookHandler) Handle(ctx context.Context, r slog.Record) error {
	h.onRecord(r)
	return h.Handler.Handle(ctx, r)
}

func TestRelaySpareRecoversAfterDataSlotsFill(t *testing.T) {
	relay := newFakeRelayServer(t)
	refused := make(chan struct{}, 4)
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	key, err := NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(logHookHandler{
		Handler: slog.NewTextHandler(io.Discard, nil),
		onRecord: func(r slog.Record) {
			if r.Message == "mobile.relay_data_refused" {
				select {
				case refused <- struct{}{}:
				default:
				}
			}
		},
	})
	gw := New(Config{Key: key, ComputerName: "Studio Mac"}, http.NotFoundHandler(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{}}, logger)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = gw.relayControl(ctx, &relayLink{url: relay.wsURL()})
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})

	ctrl := <-relay.control
	t.Cleanup(func() { _ = ctrl.Close() })

	// Fill all maxRelayDataSockets slots with open data sockets.
	openConns := make([]*websocket.Conn, 0, maxRelayDataSockets)
	for i := range maxRelayDataSockets {
		if err := ctrl.WriteJSON(relayMessage{Type: "open", Conn: fmt.Sprintf("open-%d", i), Ticket: "t"}); err != nil {
			t.Fatalf("send open %d: %v", i, err)
		}
		d := <-relay.dataConn
		conn := d.conn
		t.Cleanup(func() { _ = conn.Close() })
		openConns = append(openConns, conn)
	}

	// Offer a spare while every data slot is busy and wait until relayControl
	// has actually refused it before releasing any open slot.
	if err := ctrl.WriteJSON(relayMessage{Type: "spare", Conn: "spare-full", Ticket: "t"}); err != nil {
		t.Fatalf("send full spare: %v", err)
	}
	select {
	case <-refused:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for full-slot spare refusal")
	}

	// Close all open data sockets and wait for each host handler to echo EOF so
	// slots drain back to zero before offering the recovery spare.
	for _, c := range openConns {
		_ = c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		_ = c.SetReadDeadline(time.Now().Add(time.Second))
		_, _, _ = c.ReadMessage()
		_ = c.Close()
	}

	// A subsequent spare offer must now succeed.
	if err := ctrl.WriteJSON(relayMessage{Type: "spare", Conn: "spare-recovered", Ticket: "t"}); err != nil {
		t.Fatalf("send recovered spare: %v", err)
	}
	select {
	case d := <-relay.dataConn:
		t.Cleanup(func() { _ = d.conn.Close() })
		if d.id != "spare-recovered" {
			t.Fatalf("dialed data conn %q, want spare-recovered", d.id)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("host never accepted a spare after data slots freed (spareHeld latched permanently)")
	}
}

func TestRelayIdleSpareClosesAfterSilenceTimeout(t *testing.T) {
	previous := relaySilenceTimeout
	relaySilenceTimeout = 300 * time.Millisecond
	t.Cleanup(func() { relaySilenceTimeout = previous })

	relay := newFakeRelayServer(t)
	gw := newTestGateway(t, http.NotFoundHandler(), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{}})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = gw.relayControl(ctx, &relayLink{url: relay.wsURL()})
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})

	ctrl := <-relay.control
	t.Cleanup(func() { _ = ctrl.Close() })

	// Keep the control link alive with pings while testing the idle spare socket.
	stopCtrlPing := make(chan struct{})
	ctrlPingDone := make(chan struct{})
	var ctrlMu sync.Mutex
	go func() {
		defer close(ctrlPingDone)
		ticker := time.NewTicker(75 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-stopCtrlPing:
				return
			case <-ticker.C:
				ctrlMu.Lock()
				_ = ctrl.WriteControl(websocket.PingMessage, []byte("c"), time.Now().Add(time.Second))
				ctrlMu.Unlock()
			}
		}
	}()
	t.Cleanup(func() {
		close(stopCtrlPing)
		<-ctrlPingDone
	})

	ctrlMu.Lock()
	err := ctrl.WriteJSON(relayMessage{Type: "spare", Conn: "spare-1", Ticket: "t"})
	ctrlMu.Unlock()
	if err != nil {
		t.Fatalf("send spare-1: %v", err)
	}
	first := <-relay.dataConn
	t.Cleanup(func() { _ = first.conn.Close() })

	// Pings refresh the idle spare deadline so an active spare stays open past
	// one silence window.
	pongCh := make(chan struct{}, 5)
	first.conn.SetPongHandler(func(string) error {
		pongCh <- struct{}{}
		return nil
	})
	firstClosed := make(chan error, 1)
	go func() {
		_, _, readErr := first.conn.ReadMessage()
		firstClosed <- readErr
	}()
	for range 4 {
		time.Sleep(100 * time.Millisecond)
		if err := first.conn.WriteControl(websocket.PingMessage, []byte("p"), time.Now().Add(time.Second)); err != nil {
			t.Fatalf("ping idle spare: %v", err)
		}
		select {
		case <-pongCh:
		case <-time.After(time.Second):
			t.Fatal("idle spare did not answer ping")
		}
	}

	// Stopping pings must close the idle spare and release spareHeld so a new
	// spare offer is accepted.
	select {
	case readErr := <-firstClosed:
		if readErr == nil {
			t.Fatal("expected idle spare read error after silence timeout")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("idle spare stayed open past silence timeout")
	}

	ctrlMu.Lock()
	err = ctrl.WriteJSON(relayMessage{Type: "spare", Conn: "spare-2", Ticket: "t"})
	ctrlMu.Unlock()
	if err != nil {
		t.Fatalf("send spare-2: %v", err)
	}
	select {
	case second := <-relay.dataConn:
		t.Cleanup(func() { _ = second.conn.Close() })
		if second.id != "spare-2" {
			t.Fatalf("dialed replacement spare %q, want spare-2", second.id)
		}
	case <-time.After(time.Second):
		t.Fatal("host did not accept replacement spare after idle spare timed out")
	}
}
