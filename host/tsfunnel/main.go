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
//	TOS_DNS       可选，逗号分隔的 DNS 服务器（安卓宿主传手机当前网络的）/ optional comma-separated DNS servers (the
//	              Android host passes the phone's current ones)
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
	"path"
	"strings"
	"sync"
	"syscall"
	"time"

	// 系统里没有根证书时（精简镜像、安卓）用 Go 自带的一份，申请 HTTPS 证书、连控制服务器都靠它。/ With no root
	// certificates on the system (slim images, Android) Go's bundled set is used; requesting the HTTPS certificate and
	// reaching the control server depend on it.
	_ "golang.org/x/crypto/x509roots/fallback"
	// 在安卓上当普通程序跑：App 拿不到 netlink 和 /proc/net（读不了网卡），也没有 /etc/resolv.conf；这个包补上网卡
	// 列表、经系统的 dnsproxyd 解析域名、用系统证书库。普通 Linux 上不起作用。/ Running as a plain program on
	// Android: apps get no netlink or /proc/net (no interface list) and no /etc/resolv.conf; this package supplies the
	// interface list, resolves through the system's dnsproxyd and uses the system certificate store. Inert on regular
	// Linux.
	_ "tailscale.com/feature/androidbin"
	"tailscale.com/net/dnscache"
	"tailscale.com/net/netns"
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

// 安卓上没有 /etc/resolv.conf，Go 默认去问 [::1]:53（不存在）；androidbin 的 androiddns 在宿主 App 的子进程里实测也
// 查不通（探测能连上，真查询不回）。所以没有 /etc/resolv.conf 时一律用这里：先问 TOS_DNS 给的手机当前 DNS，再依次问
// 几个公共 DNS，每次查询换下一个；UDP 不通时 Go 会自己改用 TCP。启动时用每个服务器查一次控制服务器，结果打进日志。
// Android has no /etc/resolv.conf and Go asks [::1]:53 (nothing there); androidbin's androiddns was also observed to
// fail in the host app's child process (its probe connects, real queries get no answer). So without /etc/resolv.conf
// this always takes over: the phone's current DNS from TOS_DNS first, then a few public resolvers, moving to the next
// on each query; Go falls back to TCP by itself when UDP fails. At start each server looks up the control server once
// and the results go to the log.
func setupDNS() {
	if _, err := os.Stat("/etc/resolv.conf"); err == nil {
		return
	}
	var servers []string
	seen := map[string]bool{}
	for _, s := range strings.Split(os.Getenv("TOS_DNS")+",223.5.5.5,119.29.29.29,1.1.1.1,8.8.8.8", ",") {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if net.ParseIP(s) != nil {
			s = net.JoinHostPort(s, "53")
		}
		if !seen[s] {
			seen[s] = true
			servers = append(servers, s)
		}
	}
	var mu sync.Mutex
	next := 0
	dial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		mu.Lock()
		s := servers[next%len(servers)]
		next++
		mu.Unlock()
		d := net.Dialer{Timeout: 3 * time.Second}
		return d.DialContext(ctx, network, s)
	}
	// 改默认解析器本身（不换对象，先拿了它的代码也跟着变），再把 Tailscale 自己的 dnscache 指过来：它启动时就建了
	// 一个不看默认解析器的，安卓上照样去问 [::1]:53。/ Change the default resolver in place (not a new object, so
	// code holding it follows), and point Tailscale's own dnscache here: it builds one at start that ignores the
	// default resolver and still asks [::1]:53 on Android.
	net.DefaultResolver.PreferGo = true
	net.DefaultResolver.Dial = dial
	dnscache.Get().Forward = &net.Resolver{PreferGo: true, Dial: dial}
	logf := log.New(os.Stderr, "", 0).Printf
	logf("dns: no system resolver; using %s", strings.Join(servers, " "))
	// 自检：每个服务器单独查一次控制服务器。/ Self-check: each server looks up the control server once.
	go func() {
		for _, s := range servers {
			srv := s
			r := &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
				d := net.Dialer{Timeout: 3 * time.Second}
				return d.DialContext(ctx, network, srv)
			}}
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			t0 := time.Now()
			ips, err := r.LookupHost(ctx, "controlplane.tailscale.com")
			cancel()
			if err != nil {
				logf("dns check %s: failed after %v: %v", srv, time.Since(t0).Round(time.Millisecond), err)
			} else {
				logf("dns check %s: ok %v %v", srv, time.Since(t0).Round(time.Millisecond), ips)
			}
		}
	}()
}

// 只放行设备接口。先规范化：带 .. 或规范化后变了样的（/v1/../panel/ 这种）一律不放。/ Only the device API passes.
// Normalised first: anything with .. or that changes under normalisation (such as /v1/../panel/) is refused.
func allowed(p string) bool {
	if strings.Contains(p, "..") {
		return false
	}
	c := path.Clean(p)
	if strings.HasSuffix(p, "/") && c != "/" {
		c += "/"
	}
	if c != p {
		return false
	}
	return p == "/healthz" || strings.HasPrefix(p, "/v1/")
}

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
	// 不往 Tailscale 上传运行日志（log.tailscale.com）：只是诊断用，在国内常常连不上、白白重试。/ No runtime log
	// upload to Tailscale (log.tailscale.com): diagnostics only, often unreachable from mainland China and retried for
	// nothing.
	os.Setenv("TS_NO_LOGS_NO_SUPPORT", "true")
	setupDNS()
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
	// tsnet 的细节日志只在启动后头 3 分钟（或 TOS_FUNNEL_VERBOSE=1 时一直）打到 stderr，查连不上时有东西看，平时不刷屏。
	// tsnet's detail log goes to stderr only for the first 3 minutes after start (always with TOS_FUNNEL_VERBOSE=1),
	// so there is something to read when it cannot connect without flooding the log otherwise.
	verboseUntil := time.Now().Add(3 * time.Minute)
	always := os.Getenv("TOS_FUNNEL_VERBOSE") == "1"
	detail := log.New(os.Stderr, "v ", 0)
	srv := &tsnet.Server{
		Dir:      dir,
		Hostname: name,
		AuthKey:  os.Getenv("TS_AUTHKEY"),
		Logf: func(format string, args ...any) {
			if always || time.Now().Before(verboseUntil) {
				detail.Printf(format, args...)
			}
		},
		UserLogf: log.New(os.Stderr, "", 0).Printf,
		// 连控制服务器等走主机网络的连接用普通拨号：tsnet 默认的拨号器在 Linux 上要打路由标记、绑网卡，要读路由表，
		// 安卓上 App 没这些权限。/ Host-network dials (the control server and the like) use a plain dialer: tsnet's
		// default one on Linux sets routing marks and binds to an interface after reading the routing table, none of
		// which an Android app may do.
		SystemDial: func(ctx context.Context, network, address string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, network, address)
		},
	}
	// 安卓上整个关掉 netns：中继（DERP）、netcheck、STUN 也走普通套接字。非 root 打不了 SO_MARK，tailscale 退回
	// SO_BINDTODEVICE 绑“默认路由网卡”，安卓的策略路由让它猜错（或绑到 lo），结果只有控制服务器连得上、中继全超时，
	// Funnel 进来的连接到不了这台。tsnet 在用户态，没有 TUN，不会绕回自己，用不着 netns。Docker 不变。
	// On Android turn netns off entirely so DERP, netcheck and STUN use plain sockets too. Without root SO_MARK fails
	// and tailscale falls back to SO_BINDTODEVICE on the "default route interface", which Android's policy routing
	// makes it guess wrong (or lo): only the control server connects, every relay times out and Funnel connections
	// never reach this node. tsnet is userspace with no TUN, so there is no loop for netns to prevent. Docker is
	// unchanged.
	if onAndroid() {
		netns.SetEnabled(false)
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

// 是不是在安卓上跑（安卓宿主把它当子进程起，继承 ANDROID_ROOT；保险起见也看 app_process）。/ Whether this runs on
// Android (the Android host starts it as a child, which inherits ANDROID_ROOT; app_process is checked as a backup).
func onAndroid() bool {
	if os.Getenv("ANDROID_ROOT") != "" {
		return true
	}
	_, err := os.Stat("/system/bin/app_process")
	return err == nil
}
