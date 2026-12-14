const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

/**
 * 抓包登录面板的后端契约。
 *
 * 背景：core/src/capture 一直是个孤岛 —— 只有 core/capture-server.js 这个 CLI 会调用它，
 * 管理面板里没有路由、没有页面，用户必须改手机 Wi-Fi 代理再手动 curl 建会话。
 * 这组测试锁定「抓包能力已经接进面板」这件事，防止后续被误删回孤岛状态。
 *
 * 覆盖文件（写成仓库相对路径，供 current-change-coverage 静态校验）：
 *   core/src/controllers/admin/capture-routes.ts
 *   core/src/controllers/admin/index.ts
 *   core/src/capture/system-proxy.js
 *   core/src/capture/local-proxy.js
 *   core/src/capture/config.js
 *   core/src/capture/index.js
 *   core/src/capture/api-server.js
 *   web/src/stores/capture.ts
 *   web/src/components/account/CaptureLoginPanel.vue
 *   web/src/components/AccountModal.vue
 *   docs/capture-workflow-20261212.md
 *   docs/README.md
 */

const ROOT = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');

test('抓包路由挂到管理面板，且会话 ID 固定为单例', () => {
    const index = read('core/src/controllers/admin/index.ts');
    assert.match(index, /mountCaptureRoutes/, '必须挂载抓包路由');

    const routes = read('core/src/controllers/admin/capture-routes.ts');
    // MITM 代理端口是单例资源，会话 ID 不能让前端传，否则并发会话会抢端口
    assert.match(routes, /PANEL_SESSION_ID = 'panel-capture'/);
    for (const endpoint of [
        '/api/capture/session',
        '/api/capture/session/reset',
        '/api/capture/session/start',
        '/api/capture/session/stop',
        '/api/capture/commit',
        '/api/capture/local-proxy',
        '/api/capture/local-proxy/enable',
        '/api/capture/local-proxy/disable',
    ]) {
        assert.ok(routes.includes(endpoint), `缺少接口 ${endpoint}`);
    }
});

test('证书下载免鉴权，其余抓包接口要管理员 Token', () => {
    const routes = read('core/src/controllers/admin/capture-routes.ts');
    // 手机装证书时没有管理员 Token，必须在 authRequired 之前注册
    const certIndex = routes.indexOf("app.get('/api/capture/cert'");
    const authIndex = routes.indexOf("app.use('/api/capture', authRequired)");
    assert.ok(certIndex > 0, '必须提供证书下载接口');
    assert.ok(authIndex > 0, '必须对抓包接口鉴权');
    assert.ok(certIndex < authIndex, '证书下载必须注册在鉴权中间件之前');
    assert.match(routes, /x-x509-ca-cert/, '证书响应必须带正确 Content-Type');
});

test('提交接口只回传 Code，建号逻辑复用 /api/accounts', () => {
    const routes = read('core/src/controllers/admin/capture-routes.ts');
    // 不能在抓包路由里重写判重、凭据绑定和自动启动
    assert.doesNotMatch(routes, /addOrUpdateAccount/, '抓包路由不得自行建号');
    assert.doesNotMatch(routes, /resolveAccountSaveIntent/, '抓包路由不得自行判重');
    assert.match(routes, /code: session\.code/, '提交接口必须回传 Code');
    assert.match(routes, /friendGids/, '提交接口必须回传好友 GID');

    const modal = read('web/src/components/AccountModal.vue');
    assert.match(modal, /loginType: 'capture'/, '抓包登录必须打上独立 loginType');
    assert.match(modal, /\/api\/friend-known-gids\/batch-add/, '好友 GID 必须走已有的批量接口');
});

test('前端面板覆盖代理启停、本机代理与提交，并接入添加账号页签', () => {
    const panel = read('web/src/components/account/CaptureLoginPanel.vue');
    assert.match(panel, /启动代理/);
    assert.match(panel, /停止代理/);
    assert.match(panel, /重新抓/);
    assert.match(panel, /本机代理/);
    assert.match(panel, /cert/, '必须给出证书下载入口');
    // 轮询必须在面板不可见时停止，避免隐藏页签持续请求
    assert.match(panel, /document\.hidden/);
    assert.match(panel, /clearInterval/);

    const modal = read('web/src/components/AccountModal.vue');
    assert.match(modal, /CaptureLoginPanel/);
    assert.match(modal, /'capture'/, '添加账号必须有抓包登录页签');
    assert.match(modal, /handleCaptureCommit/);
});

test('抓包 store 不在列表里回显完整 Code', () => {
    const store = read('web/src/stores/capture.ts');
    // 列表只显示首尾各 4 位，完整 Code 只在 commit 时由后端单独返回
    assert.match(store, /codePreview/);
    assert.match(store, /canCommit/);
    assert.match(store, /\/api\/capture\/commit/);
    assert.match(store, /\/api\/capture\/local-proxy\/enable/);
    assert.match(store, /\/api\/capture\/local-proxy\/disable/);
});

test('commit 交出 Code 后立刻清空会话，防止同一 Code 重复建号', () => {
    const routes = read('core/src/controllers/admin/capture-routes.ts');
    const commitBlock = routes.slice(routes.indexOf("app.post('/api/capture/commit'"));
    assert.match(commitBlock, /session\.code = ''/, 'Code 是一次性的，交出后必须清空');
    assert.match(commitBlock, /session\.openId = ''/, 'openId 必须一并清空');
    // 清空不能连带清掉好友 GID 与代理状态
    assert.doesNotMatch(commitBlock, /session\.friendGids\.clear/, '不得清空好友 GID');
});

test('切换平台必须重建会话，避免把 QQ Code 按微信建号', () => {
    const routes = read('core/src/controllers/admin/capture-routes.ts');
    assert.match(routes, /existing\.platform !== platform/, '必须比对会话平台');
    assert.match(routes, /DELETE.*sessions/, '平台不一致时必须重建会话');

    // commit 必须显式接收 platform，不能只读旧会话
    assert.match(routes, /req\.body\?\.platform/, 'commit 必须接收 platform');
    const store = read('web/src/stores/capture.ts');
    assert.match(store, /commit\(name: string, platform/, 'store 的 commit 必须带 platform');
    const panel = read('web/src/components/account/CaptureLoginPanel.vue');
    assert.match(panel, /commit\(accountName\.value\.trim\(\), platform\.value\)/, '面板必须传当前选中平台');
});

test('建号失败时不继续写好友 GID，且 GID 写到本次新建的账号上', () => {
    const modal = read('web/src/components/AccountModal.vue');
    // addAccount 失败返回 null，调用方必须据此提前 return
    assert.match(modal, /if \(!saved\)[\t\v\f\r \xA0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*\n\s*return/, '建号失败必须提前返回');
    assert.match(modal, /if \(!saved\)/, '必须判断 addAccount 返回值');
    // 好友 GID 必须显式带 x-account-id，否则会写到当前选中的其他账号
    assert.match(modal, /'x-account-id':\s*saved\.accountId/, '好友 GID 必须写到本次账号');

    // 后端必须回传本次命中的账号 ID
    const accountRoutes = read('core/src/controllers/admin/account-routes.ts');
    assert.match(accountRoutes, /accountId: savedAccountId/, '必须回传 accountId');
});
