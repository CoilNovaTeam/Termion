#!/usr/bin/env python3
# Прокси Termion: SOCKS5 и HTTP на одном порту, только по логину и паролю.
#
# Termion ставит его на сервер как службу systemd (termion-proxy-<порт>) и удаляет
# так же — одной кнопкой. Запуск: python3 termion-proxy.py <файл настроек .json>.
#
# Свойства:
#  - SOCKS5 (RFC 1928, вход по RFC 1929) и HTTP: CONNECT и обычные http://-запросы;
#    протокол определяется по первому байту, поэтому порт один;
#  - без логина и пароля не пускает никого, пароль хранится только как солёный SHA-256;
#  - адрес, с которого 10 раз подряд пришёл неверный пароль, блокируется на 10 минут;
#  - после открытия порта работает от пользователя nobody;
#  - ничего не пишет о том, кто куда подключался;
#  - Python 3.6+, только стандартная библиотека.

import asyncio
import base64
import binascii
import functools
import hashlib
import hmac
import json
import os
import socket
import struct
import sys
import time
from urllib.parse import urlsplit

VERSION = 1
HANDSHAKE_TIMEOUT = 20  # приветствие, вход и запрос — секунд
CONNECT_TIMEOUT = 15  # соединение с адресом назначения
DRAIN_TIMEOUT = 300  # одна сторона закрылась — сколько ждать вторую
MAX_HEAD = 16384  # заголовки HTTP-запроса
BUF = 65536
FAIL_LIMIT = 10  # неверных паролей с одного адреса...
FAIL_WINDOW = 600  # ...за 10 минут — и адрес заблокирован до конца окна


def log(msg):
    # Только ASCII: у службы может не быть UTF-8 в настройках языка.
    sys.stderr.write(msg + '\n')
    sys.stderr.flush()


class Config:
    def __init__(self, path):
        with open(path, 'r', encoding='utf-8') as f:
            raw = json.load(f)
        self.port = int(raw['port'])
        self.host = raw.get('host')  # для проверок: слушать только этот адрес
        self.max_clients = int(raw.get('maxClients', 1024))
        self.users = {}
        for user in raw.get('users', []):
            self.users[user['name'].encode('utf-8')] = (binascii.unhexlify(user['salt']), binascii.unhexlify(user['hash']))
        if not self.users:
            raise ValueError('no users in config: refusing to run an open proxy')
        if not 0 < self.port < 65536:
            raise ValueError('bad port')

    def check(self, name, password):
        entry = self.users.get(name)
        # Для неизвестного имени тоже считаем хеш: время ответа не выдаёт, есть ли такой вход.
        salt, want = entry if entry else (b'\0' * 16, b'\0' * 32)
        got = hashlib.sha256(salt + password).digest()
        return entry is not None and hmac.compare_digest(got, want)


class Guard:
    """Считает неверные пароли по адресам и не пускает тех, кто подбирает пароль."""

    def __init__(self):
        self.fails = {}

    def blocked(self, ip):
        entry = self.fails.get(ip)
        if not entry:
            return False
        if time.monotonic() - entry[1] > FAIL_WINDOW:
            del self.fails[ip]
            return False
        return entry[0] >= FAIL_LIMIT

    def failed(self, ip):
        now = time.monotonic()
        entry = self.fails.get(ip)
        if not entry or now - entry[1] > FAIL_WINDOW:
            entry = self.fails[ip] = [0, now]
        entry[0] += 1
        if entry[0] == FAIL_LIMIT:
            log('blocked %s for %d min: too many wrong passwords' % (ip, FAIL_WINDOW // 60))
        if len(self.fails) > 10000:
            old = [k for k, v in self.fails.items() if now - v[1] > FAIL_WINDOW]
            for k in old:
                del self.fails[k]

    def ok(self, ip):
        self.fails.pop(ip, None)


guard = Guard()
clients = 0


class Refused(Exception):
    """Клиенту уже ответили отказом — дальше ничего не делаем."""


def tune(writer):
    sock = writer.get_extra_info('socket')
    if sock is None:
        return
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    except OSError:
        pass


def close(writer):
    try:
        writer.close()
    except Exception:
        pass


async def open_target(host, port):
    reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), CONNECT_TIMEOUT)
    tune(writer)
    return reader, writer


# ---------- SOCKS5 ----------


def socks_code(err):
    if isinstance(err, ConnectionRefusedError):
        return 5
    if isinstance(err, (socket.gaierror, asyncio.TimeoutError)):
        return 4
    if isinstance(err, OSError) and err.errno in (101,):  # ENETUNREACH
        return 3
    if isinstance(err, OSError) and err.errno in (113,):  # EHOSTUNREACH
        return 4
    return 1


async def socks_reply(writer, code):
    writer.write(b'\x05' + bytes([code]) + b'\x00\x01\x00\x00\x00\x00\x00\x00')
    await writer.drain()


async def socks5(conf, reader, writer, ip):
    count = (await reader.readexactly(1))[0]
    methods = await reader.readexactly(count)
    if 2 not in methods:
        writer.write(b'\x05\xff')  # только вход по логину и паролю
        await writer.drain()
        raise Refused()
    writer.write(b'\x05\x02')
    await writer.drain()
    if (await reader.readexactly(1))[0] != 1:
        raise Refused()
    name = await reader.readexactly((await reader.readexactly(1))[0])
    password = await reader.readexactly((await reader.readexactly(1))[0])
    if not conf.check(name, password):
        guard.failed(ip)
        writer.write(b'\x01\x01')
        await writer.drain()
        raise Refused()
    guard.ok(ip)
    writer.write(b'\x01\x00')
    await writer.drain()

    head = await reader.readexactly(4)
    if head[0] != 5:
        raise Refused()
    cmd, atyp = head[1], head[3]
    if atyp == 1:
        host = socket.inet_ntop(socket.AF_INET, await reader.readexactly(4))
    elif atyp == 3:
        host = (await reader.readexactly((await reader.readexactly(1))[0])).decode('utf-8', 'replace')
    elif atyp == 4:
        host = socket.inet_ntop(socket.AF_INET6, await reader.readexactly(16))
    else:
        await socks_reply(writer, 8)
        raise Refused()
    port = struct.unpack('!H', await reader.readexactly(2))[0]
    if cmd != 1:  # только CONNECT
        await socks_reply(writer, 7)
        raise Refused()
    try:
        target = await open_target(host, port)
    except (OSError, asyncio.TimeoutError) as err:
        await socks_reply(writer, socks_code(err))
        raise Refused()
    await socks_reply(writer, 0)
    return target


# ---------- HTTP ----------


async def http_reply(writer, status, extra=''):
    writer.write(('HTTP/1.1 %s\r\n%sContent-Length: 0\r\nConnection: close\r\n\r\n' % (status, extra)).encode('latin-1'))
    await writer.drain()


def split_host_port(value, default_port):
    if value.startswith('['):
        end = value.find(']')
        if end < 0:
            return None
        host, rest = value[1:end], value[end + 1:]
        if rest and not rest.startswith(':'):
            return None
        port = rest[1:] if rest else ''
    elif value.count(':') == 1:
        host, port = value.split(':')
    else:
        host, port = value, ''
    if not host:
        return None
    if not port:
        return (host, default_port) if default_port else None
    if not port.isdigit() or not 0 < int(port) < 65536:
        return None
    return host, int(port)


def authorized(conf, value):
    if not value or not value[:6].lower() == 'basic ':
        return None
    try:
        decoded = base64.b64decode(value[6:].strip(), validate=True)
    except (binascii.Error, ValueError):
        return False
    name, sep, password = decoded.partition(b':')
    return bool(sep) and conf.check(name, password)


DROP = ('proxy-authorization', 'proxy-connection', 'connection', 'keep-alive')


async def http(conf, first, reader, writer, ip):
    try:
        data = first + await reader.readuntil(b'\r\n\r\n')
    except asyncio.LimitOverrunError:
        await http_reply(writer, '431 Request Header Fields Too Large')
        raise Refused()
    if len(data) > MAX_HEAD:
        await http_reply(writer, '431 Request Header Fields Too Large')
        raise Refused()
    lines = data.decode('latin-1').split('\r\n')
    parts = lines[0].split(' ')
    if len(parts) != 3 or not parts[2].startswith('HTTP/'):
        await http_reply(writer, '400 Bad Request')
        raise Refused()
    method, target, version = parts
    headers = []
    for line in lines[1:]:
        if not line:
            continue
        name, sep, value = line.partition(':')
        if not sep:
            await http_reply(writer, '400 Bad Request')
            raise Refused()
        headers.append((name.strip(), value.strip()))
    creds = next((v for n, v in headers if n.lower() == 'proxy-authorization'), None)
    verdict = authorized(conf, creds)
    if not verdict:
        # Первый запрос браузера приходит без пароля — это не подбор.
        if creds is not None:
            guard.failed(ip)
        await http_reply(writer, '407 Proxy Authentication Required', 'Proxy-Authenticate: Basic realm="Termion proxy"\r\n')
        raise Refused()
    guard.ok(ip)

    if method.upper() == 'CONNECT':
        address = split_host_port(target, None)
        if not address:
            await http_reply(writer, '400 Bad Request')
            raise Refused()
        try:
            remote = await open_target(*address)
        except asyncio.TimeoutError:
            await http_reply(writer, '504 Gateway Timeout')
            raise Refused()
        except OSError:
            await http_reply(writer, '502 Bad Gateway')
            raise Refused()
        writer.write(b'HTTP/1.1 200 Connection established\r\n\r\n')
        await writer.drain()
        return remote

    # Обычный запрос http://адрес/путь: передаём серверу как есть, без данных для прокси.
    url = urlsplit(target)
    address = split_host_port(url.netloc, 80) if url.scheme.lower() == 'http' else None
    if not address:
        await http_reply(writer, '400 Bad Request')
        raise Refused()
    path = (url.path or '/') + ('?' + url.query if url.query else '')
    head = ['%s %s %s' % (method, path, version)]
    head += ['%s: %s' % (n, v) for n, v in headers if n.lower() not in DROP]
    if not any(n.lower() == 'host' for n, _ in headers):
        head.append('Host: %s' % url.netloc)
    head.append('Connection: close')
    try:
        remote = await open_target(*address)
    except asyncio.TimeoutError:
        await http_reply(writer, '504 Gateway Timeout')
        raise Refused()
    except OSError:
        await http_reply(writer, '502 Bad Gateway')
        raise Refused()
    remote[1].write(('\r\n'.join(head) + '\r\n\r\n').encode('latin-1'))
    return remote


# ---------- передача данных ----------


async def pipe(src, dst):
    try:
        while True:
            data = await src.read(BUF)
            if not data:
                break
            dst.write(data)
            await dst.drain()
    except (ConnectionError, OSError):
        pass
    finally:
        try:
            if dst.can_write_eof():
                dst.write_eof()
        except (OSError, RuntimeError):
            pass


async def relay(reader, writer, remote):
    r2, w2 = remote
    up = asyncio.ensure_future(pipe(reader, w2))
    down = asyncio.ensure_future(pipe(r2, writer))
    try:
        _, pending = await asyncio.wait([up, down], return_when=asyncio.FIRST_COMPLETED)
        if pending:
            await asyncio.wait(pending, timeout=DRAIN_TIMEOUT)
    finally:
        for task in (up, down):
            task.cancel()
        close(w2)


async def handle(conf, reader, writer):
    global clients
    peer = writer.get_extra_info('peername')
    ip = peer[0] if peer else '?'
    if guard.blocked(ip) or clients >= conf.max_clients:
        close(writer)
        return
    clients += 1
    try:
        tune(writer)

        async def negotiate():
            first = await reader.readexactly(1)
            if first == b'\x05':
                return await socks5(conf, reader, writer, ip)
            return await http(conf, first, reader, writer, ip)

        remote = await asyncio.wait_for(negotiate(), HANDSHAKE_TIMEOUT + CONNECT_TIMEOUT)
        await relay(reader, writer, remote)
    except (Refused, asyncio.TimeoutError, asyncio.IncompleteReadError, ConnectionError, OSError):
        pass
    except Exception as err:  # чтобы одна странная попытка не уронила службу
        log('error: %r' % (err,))
    finally:
        clients -= 1
        close(writer)


def drop_privileges():
    # Только Linux: в Windows (где прокси запускают проверки) этих функций нет.
    getuid = getattr(os, 'getuid', None)
    if getuid is None or getuid() != 0:
        return
    pwd = __import__('pwd')
    try:
        user = pwd.getpwnam('nobody')
    except KeyError:
        log('warning: no user "nobody", running as root')
        return
    getattr(os, 'setgroups')([])
    getattr(os, 'setgid')(user.pw_gid)
    getattr(os, 'setuid')(user.pw_uid)


def main():
    if len(sys.argv) != 2:
        log('usage: termion-proxy.py <config.json>')
        sys.exit(2)
    conf = Config(sys.argv[1])
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    servers = []
    hosts = [conf.host] if conf.host else ['0.0.0.0', '::']
    serve = functools.partial(handle, conf)
    for host in hosts:
        try:
            servers.append(loop.run_until_complete(asyncio.start_server(serve, host, conf.port, reuse_address=True)))
        except OSError as err:
            # Без IPv6 на сервере — работаем только по IPv4; без IPv4 — это уже ошибка.
            if host != '::':
                raise
            log('IPv6 not available: %s' % err)
    drop_privileges()
    log('termion-proxy %d listening on port %d' % (VERSION, conf.port))
    try:
        loop.run_forever()
    finally:
        for server in servers:
            server.close()


if __name__ == '__main__':
    main()
