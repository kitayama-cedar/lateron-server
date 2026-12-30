"""仅在回环地址使用发布包、临时统一 SQLite 库和独立 Caddy 进程。"""
import gzip
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import ExitStack, closing


SYNC = '/api/v1/account/library/sync/'


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def start(stack, cmd, port, env, cwd=None):
    process = subprocess.Popen(cmd, env=env, cwd=cwd, stdout=subprocess.DEVNULL)
    stack.callback(stop, process)
    for _ in range(100):
        if process.poll() is not None:
            raise RuntimeError('测试进程启动失败')
        try:
            socket.create_connection(('127.0.0.1', port), timeout=1).close()
            return
        except OSError:
            time.sleep(0.05)
    raise TimeoutError('测试服务未就绪')


def headers(token=None, client=None, version='1'):
    result = {'Content-Type': 'application/json', 'Accept-Encoding': 'gzip',
              'x-folinel-sync-version': version}
    if token:
        result['Authorization'] = f'Bearer {token}'
    if client:
        result['x-folinel-sync-client'] = client
    return result


def request(port, path, payload=None, token=None, expected=200, method=None,
            client=None, version='1'):
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=4)) as connection:
        connection.request(method or ('POST' if payload is not None else 'GET'), path,
                           json.dumps(payload).encode() if payload is not None else None,
                           headers(token, client, version))
        with connection.getresponse() as response:
            assert response.status == expected, f'{path} HTTP {response.status}，预期 {expected}'
            raw = response.read()
            encoding = response.getheader('Content-Encoding')
            if encoding == 'gzip':
                raw = gzip.decompress(raw)
            return json.loads(raw) if raw else None, encoding


def update_frame(response):
    fields = {}
    while True:
        line = response.readline()
        assert line, 'SSE 提前关闭'
        line = line.strip()
        if not line:
            break
        name, value = line.split(b':', 1)
        fields[name] = value.strip()
    assert fields == {b'event': b'update', b'data': b'1'}, 'SSE 不是轻量 update 帧'


def main(release):
    assert (release / '.lateron-managed-release').read_text().strip() == 'lateron-release-v2-bun-sync-v1'
    binary = release / 'bun'
    if not binary.is_file() or not os.access(binary, os.X_OK) or not shutil.which('caddy'):
        raise SystemExit('需要发布包内可执行的 Bun 和 PATH 中已安装的 Caddy；不会安装依赖。')
    with tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')) as temp, ExitStack() as stack:
        port = free_port()
        api_dir = release / 'apps/api'
        env = dict(PATH=os.environ.get('PATH', '/usr/bin:/bin'), HOME=temp, TMPDIR=temp,
                   XDG_DATA_HOME=f'{temp}/caddy-data', XDG_CONFIG_HOME=f'{temp}/caddy-config',
                   NODE_ENV='production', API_HOST='127.0.0.1', API_PORT=str(port),
                   API_DOCS_ENABLED='false', SQLITE_DATABASE_PATH=f'{temp}/folinel.sqlite',
                   BETTER_AUTH_SECRET=str(uuid.uuid4()), BETTER_AUTH_URL=f'http://127.0.0.1:{port}')
        # 不读取真实环境或业务库；直接建立合成基础会话，不发邮件、不保存密码。
        owner, other = str(uuid.uuid4()), str(uuid.uuid4())
        native, web, plugin, outsider = [str(uuid.uuid4()) for _ in range(4)]
        actors = [{'owner': owner, 'tokens': [native, web, plugin], 'role': 'user'},
                  {'owner': other, 'tokens': [outsider], 'role': 'super_admin'}]
        subprocess.run([binary, 'scripts/init-sqlite.ts'], env=env, cwd=api_dir,
                       check=True, stdout=subprocess.DEVNULL)
        seed = """
import { randomUUID } from 'node:crypto';
import { db, closeDatabase } from './src/db/sqlite/runtime';
import { user, session } from './src/db/sqlite/schema';
try {
  await db.transaction(async tx => {
    for (const actor of ACTORS) {
      await tx.insert(user).values({ id: actor.owner, name: '隔离测试',
        email: `${actor.owner}@example.test`, emailVerified: true, role: actor.role });
      for (const token of actor.tokens) await tx.insert(session).values({
        id: randomUUID(), userId: actor.owner, token, expiresAt: new Date(Date.now() + 300000) });
    }
  });
} finally { await closeDatabase(); }
""".replace('ACTORS', json.dumps(actors))
        # 失败时不把含临时 token 的命令或 SQL 参数写入日志。
        seeded = subprocess.run([binary, '-e', seed], env=env, cwd=api_dir, capture_output=True)
        if seeded.returncode:
            raise RuntimeError('临时测试身份初始化失败')
        start(stack, [binary, 'src/index.ts'], port, env, cwd=api_dir)
        proxy, web_proxy, site_proxy, admin_proxy, www_proxy = [free_port() for _ in range(5)]
        static = Path(temp) / 'static'
        (static / 'zh/checkout').mkdir(parents=True)
        (static / 'assets').mkdir()
        (static / 'index.html').write_text('<html>isolated</html>')
        (static / 'zh/checkout/index.html').write_text('<html>checkout</html>')
        (static / 'assets/app-Ab123456.js').write_text('/* isolated */' * 100)
        caddyfile = (release / 'deploy/Caddyfile').read_text()
        for domain, number in [('api.whispera.ink', proxy), ('read.whispera.ink', web_proxy),
                               ('admin.whispera.ink', admin_proxy), ('www.whispera.ink', www_proxy),
                               ('whispera.ink', site_proxy)]:
            caddyfile = caddyfile.replace(domain + ' {', f'http://127.0.0.1:{number} {{')
        caddyfile = caddyfile.replace('127.0.0.1:8787', f'127.0.0.1:{port}')
        for root in ['/srv/folinel/site', '/srv/lateron/web', '/opt/lateron/current/apps/admin/dist']:
            caddyfile = caddyfile.replace(root, str(static))
        caddyfile = caddyfile.replace('/var/log/caddy/folinel-access.log', f'{temp}/access.log')
        config = Path(temp) / 'Caddyfile'
        config.write_text('{\n\tadmin off\n\tauto_https off\n\tdefault_bind 127.0.0.1\n}\n' + caddyfile)
        start(stack, ['caddy', 'run', '--config', config], proxy, env)
        for number in (web_proxy, site_proxy, admin_proxy):
            for path, expected, cache in [('/', 200, 'no-cache'), ('/assets/app-Ab123456.js', 200, 'immutable'),
                                          ('/assets/missing-Ab123456.js', 404, None)]:
                with closing(http.client.HTTPConnection('127.0.0.1', number, timeout=4)) as connection:
                    connection.request('GET', path)
                    with connection.getresponse() as response:
                        assert response.status == expected, f'{path} static HTTP {response.status}'
                        if cache:
                            assert cache in response.getheader('Cache-Control', ''), response.getheaders()
                        else:
                            assert 'immutable' not in response.getheader('Cache-Control', '')
                        assert response.getheader('X-Content-Type-Options') == 'nosniff'
        assert request(site_proxy, '/api/v1/site-notice')[0] == {'data': None}
        assert request(site_proxy, '/api/v1/pricing')[0] == {'data': {}}
        request(site_proxy, '/api/v1/releases/latest')
        for path, method in [('/api/auth/get-session', 'GET'), ('/api/v1/pricing', 'POST')]:
            with closing(http.client.HTTPConnection('127.0.0.1', site_proxy, timeout=4)) as connection:
                connection.request(method, path)
                with connection.getresponse() as response:
                    assert response.status == 404
        request(web_proxy, SYNC + 'access', token=web)
        request(proxy, '/health')
        identity, _ = request(proxy, SYNC + 'access', token=native)
        assert identity['data']['ownerId'] == owner
        for token in (web, plugin):
            assert request(proxy, SYNC + 'access', token=token)[0] == identity
        assert request(proxy, SYNC + 'access', token=outsider)[0]['data']['libraryId'] != identity['data']['libraryId']

        markdown = 'Folinel 私人正文接口检查\n' * 80
        key = 'p1:' + hashlib.sha256(('folinel.markdown.v1\0' + markdown).encode()).hexdigest()
        # 使用合法请求体，避免模型校验的 422 掩盖路由鉴权检查。
        for route, payload in [('access', None), ('events', None), ('exchange', {'reader': True}),
                               ('body/put', {'key': key, 'markdown': markdown}), ('body/get', {'key': key})]:
            request(proxy, SYNC + route, payload, expected=401)
        request(proxy, SYNC + 'exchange', {'reader': True}, native, expected=426, version='0')
        assert request(proxy, SYNC + 'exchange', {'reader': True}, native)[0]['data']['articles'] == []
        assert request(proxy, SYNC + 'body/put', {'key': key, 'markdown': markdown}, native)[0] == {'data': {'key': key}}
        request(proxy, SYNC + 'body/get', {'key': key}, native, expected=404)

        # 网页版接收原生客户端写入；插件补拉同一内容库。SSE 不压缩、不携带正文。
        with closing(http.client.HTTPConnection('127.0.0.1', proxy, timeout=4)) as connection:
            connection.request('GET', SYNC + 'events', headers=headers(web, str(uuid.uuid4())))
            with connection.getresponse() as response:
                assert response.status == 200
                assert response.getheader('Content-Type').startswith('text/event-stream')
                assert not response.getheader('Content-Encoding')
                update_frame(response)
                url = 'https://example.test/article'
                entry = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps(['folinel.entry.v1', url], separators=(',', ':'))))
                operation = {'type': 'save', 'entry': entry, 'key': key, 'url': url,
                             'title': '隔离测试文章', 'summary': '', 'author': '', 'kind': 'article',
                             'cover': None, 'revision': str(uuid.uuid4()), 'refresh': False,
                             'resultJson': json.dumps({'platform': 'generic_web', 'type': 'richtext', 'title': '测试', 'content': '', 'sourceUrl': url, 'media': [], 'usedBrowser': True, 'subtitleResult': None}),
                             'writer': str(uuid.uuid4()), 'time': 1000000}
                assert request(proxy, SYNC + 'exchange', {'operation': operation}, native)[0] == {'data': {'changed': True}}
                update_frame(response)
                snapshot = request(proxy, SYNC + 'exchange', {'reader': True}, plugin)[0]['data']
                assert snapshot['articles'][0]['entry']['id'] == entry
                assert snapshot['articles'][0]['content']['body_key'] == key
                assert request(proxy, SYNC + 'exchange', {'reader': True, 'version': snapshot['version']}, web)[0] == {'data': {'version': snapshot['version']}}
                assert request(proxy, SYNC + 'exchange', {'operation': operation}, native)[0] == {'data': {'changed': False}}
                body, encoding = request(proxy, SYNC + 'body/get', {'key': key}, plugin)
                assert body == {'data': {'key': key, 'markdown': markdown}}
                assert encoding == 'gzip', '普通 JSON 应经 Caddy 压缩'
                # 其它账号即使是超级管理员也不能读取本人的私人正文。
                request(proxy, SYNC + 'body/get', {'key': key}, outsider, expected=404)
                assert request(proxy, SYNC + 'exchange', {'reader': True}, outsider)[0]['data']['articles'] == []
                assert request(proxy, SYNC + 'exchange', {'operation': {'type': 'delete', 'entry': entry, 'time': 2000000}}, plugin)[0] == {'data': {'changed': True}}
                update_frame(response)
                request(proxy, SYNC + 'body/get', {'key': key}, native, expected=404)

        # 经发布包的真实迁移和代理验证删除释放名额、跨客户端恢复与分页读取。
        assert request(proxy, SYNC + 'quota', token=native)[0]['data'] == {'used': 0, 'limit': 200}
        trash = request(web_proxy, SYNC + 'trash', {}, web)[0]['data']
        assert len(trash['items']) == 1 and trash['items'][0]['entry'] == entry
        restore = {'type': 'restore', 'entry': entry, 'deletion': trash['items'][0]['deletion'], 'time': 3000000}
        assert request(proxy, SYNC + 'exchange', {'operation': restore}, plugin)[0]['data']['changed']
        assert request(proxy, SYNC + 'quota', token=native)[0]['data'] == {'used': 1, 'limit': 200}
        page = request(web_proxy, SYNC + 'page', {}, web)[0]['data']
        assert page['next'] is None and [item['entry']['id'] for item in page['articles']] == [entry]
        assert request(proxy, SYNC + 'body/get', {'key': key}, native)[0]['data']['markdown'] == markdown

        # 已退役的路径必须 404，不能被旧代理或兼容路由复活。
        retired = [('GET', '/api/v1/account/library/crdt-access'),
                   ('GET', '/api/v1/account/library/crdt/events'),
                   ('GET', '/api/v1/account/sync-notifications'),
                   ('GET', '/api/v1/account/sync-notifications/stream'),
                   ('POST', '/api/v1/account/sync-notifications')]
        retired += [('POST', '/api/v1/account/library/crdt/' + route)
                    for route in ('push', 'pull', 'extension', 'body/put', 'body/get')]
        for method, path in retired:
            request(proxy, path, {} if method == 'POST' else None, native, expected=404, method=method)
        print('发布包通过官网公开API白名单、静态缓存/404、统一同步、私人正文隔离与SSE检查。')


if __name__ == '__main__':
    main(Path(sys.argv[1]).resolve())
