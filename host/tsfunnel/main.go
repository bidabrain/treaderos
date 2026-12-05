// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0

// tos-funnel：宿主的 Tailscale Funnel 外网入口。用 Tailscale 的 tsnet 库在进程里加入 tailnet（不要 TUN、不要 root，
// 安卓上不占 VPN），在公网 443 上用 Funnel 收请求，只把设备接口 /v1/ 和 /healthz 转给本机宿主，其它路径（面板）
// 一律 404，转发时加 X-Tos-Funnel: 1 让宿主认得这是外网来的。状态（要登录时的链接、外网地址、出错）每变一次往
// stdout 写一行 JSON，宿主读它显示在面板上。
//
// tos-funnel: the host's Tailscale Funnel entrance. It joins the tailnet in-process with Tailscale's tsnet library
// (no TUN, no root, no VPN slot on Android), takes requests on public port 443 through Funnel, forwards only the
// device API /v1/ and /healthz to the local host and answers everything else (the panel) with 404, adding
// X-Tos-Funnel: 1 so the host knows the request came from outside. Each status change (the login link, the public
// address, errors) goes to stdout as one JSON line for the host to show in the panel.
//
// 环境变量 / Environment:
//
//	TS_STATE_DIR  登录状态目录（必填）/ login state directory (required)
//	TS_HOSTNAME   在 tailnet 里的名字，默认 treaderos-host / name on the tailnet, default treaderos-host
//	TS_AUTHKEY    可选的授权密钥；没有就走登录链接 / optional auth key; the login link otherwise
//	TOS_TARGET    宿主地址，默认 http://127.0.0.1:8090 / the host, default http://127.0.0.1:8090
//	TOS_DNS       可选，域名解析服务器（安卓上没有 /etc/resolv.conf）/ optional DNS server (Android has no
//	              /etc/resolv.conf), such as 223.5.5.5:53
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	// 系统里没有根证书时（精简镜像、安卓）用 Go 自带的一份，申请 HTTPS 证书、连控制服务器都靠它。/ With no root
	// certificates on the system (slim images, Android) Go's bundled set is used; requesting the HTTPS certificate and
	// reaching the control server depend on it.
	_ "golang.org/x/crypto/x509roots/fallback"
	"tailscale.com/tsnet"
)

const version = "1"

var outMu sync.Mutex

// 往 stdout 写一行状态。/ Write one status line to stdout.
func emit(v map[string]any) {
	outMu.Lock()
	defer outMu.Unlock()
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

// 只放行设备接口。/ Only the device API passes.
func allowed(p string) bool { return p == "/healthz" || strings.HasPrefix(p, "/v1/") }

func proxy(target *url.URL) http.Handler {
	rp := httputil.NewSingleHostReverseProxy(target)
	base := rp.Director
	rp.Director = func(r *http.Request) {
		base(r)
		r.Header.Set("X-Tos-Funnel", "1")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !allowed(r.URL.Path) {
			http.Error(w, `{"error":"not found"}`, http.StatusNotFound)
			return
		}
		rp.ServeHTTP(w, r)
	})
}

// 安卓上 Go 找不到系统的 DNS 设置：给了 TOS_DNS 就都问它。/ On Android Go finds no system DNS settings: with
// TOS_DNS set, every lookup asks it.
func useDNS(server string) {
	if server == "" {
		return
	}
	if !strings.Contains(server, ":") {
		server += ":53"
	}
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, server)
		},
	}
}

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "-version") {
		fmt.Println("tos-funnel " + version)
		return
	}
	dir := os.Getenv("TS_STATE_DIR")
	if dir == "" {
		emit(map[string]any{"state": "error", "error": "TS_STATE_DIR is not set"})
		os.Exit(2)
	}
	useDNS(os.Getenv("TOS_DNS"))
	targetStr := os.Getenv("TOS_TARGET")
	if targetStr == "" {
		targetStr = "http://127.0.0.1:8090"
	}
	target, err := url.Parse(targetStr)
	if err != nil {
		emit(map[string]any{"state": "error", "error": "bad TOS_TARGET: " + err.Error()})
		os.Exit(2)
	}
	name := os.Getenv("TS_HOSTNAME")
	if name == "" {
		name = "treaderos-host"
	}
	srv := &tsnet.Server{
		Dir:      dir,
		Hostname: name,
		AuthKey:  os.Getenv("TS_AUTHKEY"),
		Logf:     func(string, ...any) {},   // tsnet 自己的细节日志不要 / tsnet's own detail logs are dropped
		UserLogf: log.New(os.Stderr, "", 0).Printf,
	}
	defer srv.Close()
	if err := srv.Start(); err != nil {
		emit(map[string]any{"state": "error", "error": err.Error()})
		os.Exit(1)
	}
	lc, err := srv.LocalClient()
	if err != nil {
		emit(map[string]any{"state": "error", "error": err.Error()})
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// 等登录：要登录时把链接报出去，登好了往下走。/ Wait for login: report the link when one is needed, go on
	// once logged in.
	var host string
	lastState, lastURL := "", ""
	for host == "" {
		st, err := lc.StatusWithoutPeers(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			emit(map[string]any{"state": "error", "error": err.Error()})
		} else {
			if st.BackendState != lastState || st.AuthURL != lastURL {
				lastState, lastURL = st.BackendState, st.AuthURL
				emit(map[string]any{"state": st.BackendState, "authURL": st.AuthURL})
			}
			if st.BackendState == "Running" && st.Self != nil {
				host = strings.TrimSuffix(st.Self.DNSName, ".")
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
		}
	}

	// 只收 Funnel（公网）来的，tailnet 里的不收。后台还没开 HTTPS 证书或 Funnel 时每 15 秒再试，开好就自己连上，
	// 不用重启宿主。/ Funnel (public) traffic only, not tailnet traffic. While the admin console has not enabled HTTPS
	// certificates or Funnel yet, try again every 15 seconds and connect by itself once they are on, with no host
	// restart.
	var ln net.Listener
	lastErr := ""
	for {
		ln, err = srv.ListenFunnel("tcp", ":443", tsnet.FunnelOnly())
		if err == nil {
			break
		}
		msg := err.Error()
		if strings.Contains(strings.ToLower(msg), "funnel") || strings.Contains(strings.ToLower(msg), "https") {
			msg += " (enable HTTPS certificates and the funnel node attribute in the Tailscale admin console)"
		}
		if msg != lastErr {
			lastErr = msg
			emit(map[string]any{"state": "error", "error": msg, "host": host})
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(15 * time.Second):
		}
	}
	emit(map[string]any{"state": "Funnel", "url": "https://" + host})
	hs := &http.Server{Handler: proxy(target), ReadHeaderTimeout: 60 * time.Second}
	go func() {
		<-ctx.Done()
		shut, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = hs.Shutdown(shut)
	}()
	if err := hs.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		emit(map[string]any{"state": "error", "error": err.Error()})
		os.Exit(1)
	}
}
