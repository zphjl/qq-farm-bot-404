import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import api from '@/api'

/**
 * 抓包登录 store
 *
 * 后端已经有一套完整的 MITM 抓包能力（core/src/capture），这里只负责：
 * - 拉取会话快照（是否已抓到 Code、代理地址、好友 GID）
 * - 启停代理、重建会话
 * - 开启/关闭本机代理（PAC 自动代理）
 *
 * Code 原文只在 commit 时由后端单独返回，列表里只显示首尾各 4 位。
 */

export interface CaptureProxyInfo {
  running: boolean
  status: string
  error: string
  host: string
  addresses: Array<{ address: string, kind: string }>
  port: number
  autoStopSec: number
  certUrl: string
}

export interface CaptureFriends {
  source: string
  items: Array<{ gid: string }>
  complete: boolean
}

export interface CaptureLocalProxy {
  enabled: boolean
  supported: boolean
  pacUrl?: string
  pacPort?: number
  proxyPort?: number
  patterns?: string[]
  previous?: string
  appliedAt?: string
}

export interface CaptureSession {
  sessionId: string
  platform: 'qq' | 'wx'
  captured: boolean
  codePreview: string
  codeLength: number
  openId: string
  clientVersion: string
  friends: CaptureFriends
  proxy: CaptureProxyInfo
  localProxy: CaptureLocalProxy
}

const EMPTY_SESSION: CaptureSession = {
  sessionId: '',
  platform: 'qq',
  captured: false,
  codePreview: '',
  codeLength: 0,
  openId: '',
  clientVersion: '',
  friends: { source: '', items: [], complete: false },
  proxy: { running: false, status: 'idle', error: '', host: '', addresses: [], port: 0, autoStopSec: 0, certUrl: '/api/capture/cert' },
  localProxy: { enabled: false, supported: false },
}

export const useCaptureStore = defineStore('capture', () => {
  const session = ref<CaptureSession>({ ...EMPTY_SESSION })
  const loading = ref(false)
  const starting = ref(false)
  const stopping = ref(false)
  const committing = ref(false)
  const error = ref('')

  /** 已抓到 Code 才能提交建号 */
  const canCommit = computed(() => session.value.captured && session.value.codeLength > 0)

  /** 手机需要填的代理地址；本机模式下不需要 */
  const manualProxyHint = computed(() => {
    if (session.value.localProxy.enabled)
      return ''
    const { host, port } = session.value.proxy
    return host && port ? `${host}:${port}` : ''
  })

  function applySession(data: Partial<CaptureSession> | null | undefined) {
    session.value = { ...EMPTY_SESSION, ...(data || {}) }
  }

  async function refresh(platform: 'qq' | 'wx' = 'qq') {
    loading.value = true
    try {
      const { data } = await api.get('/api/capture/session', { params: { platform } })
      if (data?.ok)
        applySession(data.data)
      else
        error.value = String(data?.error || '读取抓包状态失败')
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '读取抓包状态失败')
    }
    finally {
      loading.value = false
    }
  }

  async function reset(platform: 'qq' | 'wx' = 'qq') {
    error.value = ''
    try {
      const { data } = await api.post('/api/capture/session/reset', { platform })
      if (data?.ok)
        applySession(data.data)
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '重置会话失败')
      throw e
    }
  }

  async function start(platform: 'qq' | 'wx' = 'qq', advertiseHost = '') {
    starting.value = true
    error.value = ''
    try {
      const { data } = await api.post('/api/capture/session/start', { platform, advertiseHost })
      if (data?.ok)
        applySession(data.data)
      else
        error.value = String(data?.error || '启动代理失败')
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '启动代理失败')
      throw e
    }
    finally {
      starting.value = false
    }
  }

  async function stop() {
    stopping.value = true
    try {
      const { data } = await api.post('/api/capture/session/stop')
      if (data?.ok)
        applySession(data.data)
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '停止代理失败')
    }
    finally {
      stopping.value = false
    }
  }

  /** 取回 Code 与好友 GID，交给调用方走已有的建号流程 */
  async function commit(name: string, platform: 'qq' | 'wx' = session.value.platform) {
    committing.value = true
    error.value = ''
    try {
      const { data } = await api.post('/api/capture/commit', { name, platform })
      if (!data?.ok)
        throw new Error(String(data?.error || '提交失败'))
      return data.data as {
        code: string
        openId: string
        platform: 'qq' | 'wx'
        name: string
        clientVersion: string
        friendGids: number[]
      }
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '提交失败')
      throw e
    }
    finally {
      committing.value = false
    }
  }

  async function enableLocalProxy() {
    error.value = ''
    try {
      const { data } = await api.post('/api/capture/local-proxy/enable')
      if (data?.ok && data.data?.state)
        session.value.localProxy = data.data.state
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '启用本机代理失败')
      throw e
    }
  }

  async function disableLocalProxy() {
    error.value = ''
    try {
      const { data } = await api.post('/api/capture/local-proxy/disable')
      if (data?.ok && data.data?.state)
        session.value.localProxy = data.data.state
    }
    catch (e: any) {
      error.value = String(e?.response?.data?.error || e?.message || '关闭本机代理失败')
      throw e
    }
  }

  function resetState() {
    session.value = { ...EMPTY_SESSION }
    error.value = ''
    loading.value = false
    starting.value = false
    stopping.value = false
    committing.value = false
  }

  return {
    session,
    loading,
    starting,
    stopping,
    committing,
    error,
    canCommit,
    manualProxyHint,
    refresh,
    reset,
    start,
    stop,
    commit,
    enableLocalProxy,
    disableLocalProxy,
    resetState,
  }
})
