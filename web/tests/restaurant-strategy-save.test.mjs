import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
// eslint-disable-next-line test/no-import-node-test
import test from 'node:test'
import { effectScope, nextTick, reactive, ref } from 'vue'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const { parse, compileScript } = require('vue/compiler-sfc')

function compile(path) {
  const file = new URL(`../src/${path}`, import.meta.url)
  const source = readFileSync(file, 'utf8')
  const script = path.endsWith('.vue')
    ? compileScript(parse(source, { filename: path }).descriptor, { id: path }).content
    : source
  const { outputText } = ts.transpileModule(script, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  // eslint-disable-next-line no-new-func
  const run = new Function('require', 'module', 'exports', outputText)
  return (imports) => {
    const mod = { exports: {} }
    run(key => imports[key] || {}, mod, mod.exports)
    return mod.exports
  }
}

const panelSource = readFileSync(new URL('../src/components/settings/RestaurantStrategyPanel.vue', import.meta.url), 'utf8')
const dishes = compile('components/restaurant/RestaurantDishPolicy.vue')

function mountDish(t, initial = {}) {
  const automation = ref({
    restaurant_auto_select_dish: true,
    restaurant_inventory_first: false,
    restaurant_allow_stock_loss: true,
    ...initial,
  })
  const imports = {
    'vue': { ...require('vue'), useModel: () => automation },
    '@/data/restaurantCatalog.json': { dishes: {} },
  }
  const props = reactive({ disabled: false })
  const scope = effectScope()
  t.after(() => scope.stop())
  const state = scope.run(() => dishes(imports).default.setup(props, { expose() {} }))
  return { automation, props, state }
}

test('replacement mode switches inventory-first and stock-loss fields directly without a confirmation step', async (t) => {
  const { automation, props, state } = mountDish(t)
  // 新默认直接换菜：剩余库存按美食金币全额返还，不再要求二次确认。
  assert.equal(state.immediate.value, true)
  state.chooseMode('wait')
  await nextTick()
  assert.equal(state.immediate.value, false)
  assert.equal(automation.value.restaurant_inventory_first, true)
  assert.equal(automation.value.restaurant_allow_stock_loss, false)
  state.chooseMode('immediate')
  await nextTick()
  assert.equal(state.immediate.value, true)
  assert.equal(automation.value.restaurant_inventory_first, false)
  assert.equal(automation.value.restaurant_allow_stock_loss, true)

  props.disabled = true
  state.chooseMode('wait')
  await nextTick()
  assert.equal(state.immediate.value, true)
  props.disabled = false

  automation.value.restaurant_auto_select_dish = false
  state.chooseMode('wait')
  await nextTick()
  assert.equal(state.immediate.value, true)
  assert.equal(automation.value.restaurant_inventory_first, false)
  assert.equal(automation.value.restaurant_allow_stock_loss, true)
})

test('strategy panel delegates saving to the account settings card and validates numeric bounds', () => {
  assert.match(panelSource, /const model = defineModel<Record<string, any>>\(\{ required: true \}\)/)
  assert.match(panelSource, /restaurant_interval_minutes: \['巡查间隔（分钟）', 1, 60\]/)
  assert.match(panelSource, /restaurant_restock_threshold: \['剩余库存不超过（%）时补货', 0, 100\]/)
  assert.match(panelSource, /restaurant_quiet_start/)
  assert.match(panelSource, /请填写有效的静默开始和结束时间/)
  assert.match(panelSource, /请在账号设置中点击保存修改/)
  assert.doesNotMatch(panelSource, /api\.post\(['"]\/api\/settings/)
  assert.match(panelSource, /api\.post\(['"]\/api\/restaurant\/run-automation['"]/)
  assert.match(panelSource, /const ready = computed\(\(\) => !!currentAccountId\.value && !!model\.value\)/)
})
