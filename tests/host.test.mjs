/**
 * Host 头白名单：防 DNS 重绑定。
 *
 * 重绑定的本质是「域名解析到 127.0.0.1」，此时 Origin 与 Host 都是攻击者域名、
 * 两者相等，单靠同源比较挡不住。所以这里直接要求主机名是回环 / IP / *.local，
 * 普通域名一律拒绝。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { internals } = await import('../index.js')
const isAllowedHost = internals.isAllowedHost

test('回环地址允许', () => {
  assert.equal(isAllowedHost('127.0.0.1:56136'), true)
  assert.equal(isAllowedHost('localhost:56136'), true)
  assert.equal(isAllowedHost('[::1]:56136'), true)
})

test('局域网 IP 字面量允许（多设备通过 IP 访问）', () => {
  assert.equal(isAllowedHost('192.168.1.5:8080'), true)
  assert.equal(isAllowedHost('10.0.0.7'), true)
})

test('mDNS 的 .local 名称允许', () => {
  assert.equal(isAllowedHost('my-pc.local:8080'), true)
})

test('普通域名一律拒绝（重绑定必然用域名）', () => {
  assert.equal(isAllowedHost('evil.example:56136'), false)
  assert.equal(isAllowedHost('evil.example'), false)
  assert.equal(isAllowedHost('desktop-abc:56136'), false)
})

test('空 Host 拒绝', () => {
  assert.equal(isAllowedHost(''), false)
  assert.equal(isAllowedHost(undefined), false)
})

test('环境变量白名单可以放行自定义域名', () => {
  const before = process.env.DSH_RECYCLE_CENTER_ALLOWED_HOSTS
  process.env.DSH_RECYCLE_CENTER_ALLOWED_HOSTS = 'desktop-abc, my-pc.local:8080'
  try {
    assert.equal(isAllowedHost('desktop-abc:56136'), true)
    assert.equal(isAllowedHost('desktop-abc'), true)
    assert.equal(isAllowedHost('other-host'), false)
  } finally {
    if (before === undefined) delete process.env.DSH_RECYCLE_CENTER_ALLOWED_HOSTS
    else process.env.DSH_RECYCLE_CENTER_ALLOWED_HOSTS = before
  }
})

test('显式传入的白名单优先于环境变量', () => {
  assert.equal(isAllowedHost('only-me.lan', 'only-me.lan'), true)
  assert.equal(isAllowedHost('only-me.lan', 'someone-else.lan'), false)
})
