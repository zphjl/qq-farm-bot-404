<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import { useCaptureStore } from '@/stores/capture'

/**
 * 抓包登录面板（添加账号 → 抓包登录 页签）
 *
 * 流程：
 * 1. 启动代理 → 面板给出手机要填的代理地址和证书下载地址
 * 2. 手机装证书、填代理、打开农场
 * 3. 面板轮询到 Code 后自动允许提交
 * 4. 提交走父组件的 addAccount，复用已有的判重与自动启动
 *
 * 也支持本机代理模式：在 PC 上开 PAC 自动代理，不需要手机。
 */

const props = defineProps<{
  active: boolean
}>()

const emit = defineEmits<{
  (e: 'commit', payload: { code: string, platform: 'qq' | 'wx', name: string, friendGids: number[] }): void
}>()

const captureStore = useCaptureStore()

const accountName = ref('')
const platform = ref<'qq' | 'wx'>('qq')
const busy = ref(false)
const localProxyBusy = ref(false)

/** 证书下载地址：必须用当前面板地址拼，手机才能访问到 */
const certUrl = computed(() => {
  if (typeof window === 'undefined')
    return '/api/capture/cert'
  return `${window.location.origin}/api/capture/cert`
})

const proxyAddresses = computed(() => captureStore.session.proxy.addresses || [])
const proxyPort = computed(() => captureStore.session.proxy.port)
const proxyRunning = computed(() => captureStore.session.proxy.running)
const captured = computed(() => captureStore.session.captured)
const localProxy = computed(() => captureStore.session.localProxy)
const friendCount = computed(() => captureStore.session.friends.items.length)

const canStart = computed(() => !proxyRunning.value && !busy.value)
const canCommit = computed(() => captured.value && !busy.value)

/** 轮询：只有面板可见且代理在跑时才请求，避免无意义的后台流量 */
let pollTimer: ReturnType<typeof setInterval> | null = null

function stopPoll() {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

function startPoll() {
  stopPoll()
  pollTimer = setInterval(() => {
    if (document.hidden)
      return
    void captureStore.refresh(platform.value)
  }, 3000)
}

async function handleStart() {
  busy.value = true
  try {
    // 把面板当前访问的主机名作为手机填代理的首选提示
    const advertiseHost = typeof window !== 'undefined' ? window.location.hostname : ''
    await captureStore.start(platform.value, advertiseHost)
    startPoll()
  }
  finally {
    busy.value = false
  }
}

async function handleStop() {
  busy.value = true
  try {
    await captureStore.stop()
    stopPoll()
  }
  finally {
    busy.value = false
  }
}

async function handleReset() {
  busy.value = true
  try {
    await captureStore.reset(platform.value)
  }
  finally {
    busy.value = false
  }
}

async function handleToggleLocalProxy() {
  localProxyBusy.value = true
  try {
    if (localProxy.value.enabled)
      await captureStore.disableLocalProxy()
    else
      await captureStore.enableLocalProxy()
  }
  finally {
    localProxyBusy.value = false
  }
}

async function handleCommit() {
  busy.value = true
  try {
    // 显式传当前选中的平台，避免会话里残留的旧平台导致建号平台错位
    const result = await captureStore.commit(accountName.value.trim(), platform.value)
    emit('commit', {
      code: result.code,
      platform: result.platform,
      name: accountName.value.trim(),
      friendGids: result.friendGids || [],
    })
  }
  finally {
    busy.value = false
  }
}

// 页签切入时刷新一次并开始轮询；切走时停止，避免隐藏页签持续请求
watch(() => props.active, (active) => {
  if (active) {
    void captureStore.refresh(platform.value)
    if (proxyRunning.value)
      startPoll()
  }
  else {
    stopPoll()
  }
}, { immediate: true })

// 切换平台会重建会话，代理状态随之变化，轮询必须跟着重启或停止
watch(platform, async (next) => {
  stopPoll()
  await captureStore.refresh(next)
  if (props.active && proxyRunning.value)
    startPoll()
})

onBeforeUnmount(() => {
  stopPoll()
})
</script>

<template>
  <div class="space-y-4">
    <div v-if="captureStore.error" class="rounded p-3 text-sm" :style="{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444' }">
      {{ captureStore.error }}
    </div>

    <!-- 平台选择 -->
    <div class="flex gap-2">
      <button
        v-for="item in [{ value: 'qq', label: 'QQ' }, { value: 'wx', label: '微信' }]"
        :key="item.value"
        class="flex-1 rounded border py-1.5 text-sm transition-colors"
        :style="{
          color: platform === item.value ? 'var(--theme-primary)' : 'var(--theme-text)',
          borderColor: platform === item.value ? 'var(--theme-primary)' : 'color-mix(in srgb, var(--theme-text) 20%, transparent)',
        }"
        @click="platform = item.value as 'qq' | 'wx'"
      >
        {{ item.label }}
      </button>
    </div>

    <!-- 代理状态 -->
    <div class="rounded border p-3 text-sm" :style="{ borderColor: 'color-mix(in srgb, var(--theme-text) 12%, transparent)' }">
      <div class="flex items-center justify-between">
        <span class="font-medium">抓包代理</span>
        <span :style="{ color: proxyRunning ? '#16a34a' : 'var(--theme-text)' }">
          {{ proxyRunning ? `运行中 · 端口 ${proxyPort}` : '未启动' }}
        </span>
      </div>

      <div v-if="captureStore.session.proxy.error" class="mt-2 text-xs" :style="{ color: '#ef4444' }">
        {{ captureStore.session.proxy.error }}
      </div>

      <div class="mt-3 flex flex-wrap gap-2">
        <BaseButton v-if="canStart" size="sm" :loading="busy" @click="handleStart">
          启动代理
        </BaseButton>
        <BaseButton v-else variant="secondary" size="sm" :loading="busy" @click="handleStop">
          停止代理
        </BaseButton>
        <BaseButton variant="ghost" size="sm" :disabled="busy" @click="handleReset">
          重新抓
        </BaseButton>
      </div>
    </div>

    <!-- 本机代理模式 -->
    <div class="rounded border p-3 text-sm" :style="{ borderColor: 'color-mix(in srgb, var(--theme-text) 12%, transparent)' }">
      <div class="flex items-center justify-between">
        <span class="font-medium">本机代理（免手机）</span>
        <span :style="{ color: localProxy.enabled ? '#16a34a' : 'var(--theme-text)' }">
          {{ localProxy.enabled ? '已开启' : localProxy.supported ? '未开启' : '当前系统不支持' }}
        </span>
      </div>
      <p class="mt-1 text-xs opacity-70">
        开启后自动把本机 QQ / 微信的农场流量交给抓包代理，退出时恢复原系统代理设置。
      </p>
      <div v-if="localProxy.enabled && localProxy.pacUrl" class="mt-2 break-all text-xs opacity-80">
        PAC: {{ localProxy.pacUrl }}
      </div>
      <BaseButton
        class="mt-3"
        variant="secondary"
        size="sm"
        :disabled="!localProxy.supported || localProxyBusy"
        :loading="localProxyBusy"
        @click="handleToggleLocalProxy"
      >
        {{ localProxy.enabled ? '关闭并恢复系统代理' : '开启本机代理' }}
      </BaseButton>
    </div>

    <!-- 手机侧操作指引（本机模式下隐藏） -->
    <div
      v-if="proxyRunning && !localProxy.enabled"
      class="rounded border p-3 text-sm"
      :style="{ borderColor: 'color-mix(in srgb, var(--theme-text) 12%, transparent)' }"
    >
      <p class="font-medium">手机操作</p>
      <ol class="mt-2 ml-4 list-decimal space-y-1 text-xs opacity-80">
        <li>
          浏览器打开
          <a :href="certUrl" target="_blank" rel="noopener" class="underline" :style="{ color: 'var(--theme-primary)' }">证书下载地址</a>
          并安装信任
        </li>
        <li>Wi-Fi 代理设为手动，主机与端口见下</li>
        <li>打开农场小程序并登录</li>
      </ol>
      <div v-if="proxyAddresses.length" class="mt-2 space-y-1 text-xs">
        <div v-for="item in proxyAddresses" :key="item.address">
          <span class="opacity-60">{{ item.kind }}</span>
          <span class="ml-2 font-mono">{{ item.address }}:{{ proxyPort }}</span>
        </div>
      </div>
      <div v-else class="mt-2 text-xs opacity-70">
        未检测到局域网地址，请检查服务端网络配置。
      </div>
    </div>

    <!-- 抓取结果 -->
    <div class="rounded border p-3 text-sm" :style="{ borderColor: 'color-mix(in srgb, var(--theme-text) 12%, transparent)' }">
      <div class="flex items-center justify-between">
        <span class="font-medium">抓取结果</span>
        <span :style="{ color: captured ? '#16a34a' : 'var(--theme-text)' }">
          {{ captured ? '已抓到 Code' : '等待登录' }}
        </span>
      </div>
      <div v-if="captured" class="mt-2 space-y-1 text-xs">
        <div>Code：<span class="font-mono">{{ captureStore.session.codePreview }}</span></div>
        <div v-if="captureStore.session.clientVersion">版本：{{ captureStore.session.clientVersion }}</div>
        <div v-if="friendCount">好友 GID：{{ friendCount }} 个</div>
      </div>
      <p v-else class="mt-1 text-xs opacity-70">
        在游戏内完成一次登录后，这里会自动显示。
      </p>
    </div>

    <BaseInput v-model="accountName" label="账号备注（可选）" placeholder="留空则使用默认账号名" />

    <BaseButton :disabled="!canCommit" :loading="busy" class="w-full" @click="handleCommit">
      {{ captured ? '使用该 Code 添加账号' : '尚未抓到 Code' }}
    </BaseButton>
  </div>
</template>
