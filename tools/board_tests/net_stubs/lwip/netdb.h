// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 主机测试的 lwIP 解析：类型用系统的，解析换成测试里的假实现，不真去查 DNS。/ lwIP resolver for the host test:
// system types, with resolution swapped for the test's fake so no real DNS lookup happens.
#pragma once
#include <netdb.h>
#include <netinet/in.h>
#include <sys/socket.h>
#define getaddrinfo net_test_getaddrinfo
#define freeaddrinfo net_test_freeaddrinfo
int net_test_getaddrinfo(const char* name, const char* service, const struct addrinfo* hints, struct addrinfo** res);
void net_test_freeaddrinfo(struct addrinfo* res);
