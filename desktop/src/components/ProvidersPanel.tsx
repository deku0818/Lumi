import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  AlertTriangle,
  Check,
  SquarePen,
  Trash2,
  Plus,
  Loader2,
  Globe,
  GlobeOff,
  HelpCircle,
  SlidersHorizontal,
  X,
} from 'lucide-react'
import type {
  ActiveModel,
  CatalogEntry,
  CatalogMatch,
  ModelLimits,
  ModelPointer,
  ProviderProfile,
  ProviderProtocol,
} from '../types'
import type { Gateway } from '../gateway'
import { useI18n } from '../i18n'
import { MachineScope, useConnectedEffect } from './MachineTabs'
import { Empty, EntityCard, Field, FormModal, NativeSelect, Pill, Row, Section, SectionGroup, SecretInput, SegmentedControl, StatusDot, TextInput } from './SettingsKit'
import type { StatusTone } from './SettingsKit'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { cn, errorMessage, fmtTokensFull } from '@/lib/utils'
import { toast } from './Toast'
import { ConfirmDialog } from './ConfirmDialog'
import { CARD_L3 } from './glass'
import { ProviderLogo } from './ProviderLogo'
import {
  providerPresets,
  protocolOptions,
  compatibilityOptions,
  supportsBuiltinSearch,
  isOpenAiFamily,
  protocolShortLabel,
  protocolFullLabel,
  findPreset,
  resolveCompatibility,
  nextBaseUrlForProtocol,
  effectiveConnection,
  switchPresetState,
} from '../lib/providerPresets'

type TestResult = { ok: boolean; error?: string; latency_ms?: number; web_search?: boolean }
type RowTest = 'testing' | TestResult | undefined
type SearchProbe = 'supported' | 'unsupported' | undefined
// ctx / out = 用户填的上下文窗口 / 单次输出上限覆盖，空串 = 不覆盖（跟随探测值）。
// 存字符串而非数字：输入框清空态与「填了 0」必须可区分，且不必在每次击键时解析。
// cat = 用户指定的 models.dev 目录条目 id，空串 = 跟随自动匹配。
// protocol = OpenAI 同族单模型协议覆盖，空串 = 跟随连接默认协议。
type ModelRow = { id: number; name: string; test: RowTest; ctx: string; out: string; cat: string; protocol: '' | ProviderProtocol; webSearch: boolean; searchProbe: SearchProbe }
type Connection = Pick<ProviderProfile, 'protocol' | 'compatibility'>
type Form = { id?: string; name: string; base_url: string; api_key: string; models: ModelRow[]; preset: string; protocol: ProviderProtocol; compatibility: string }

let _rid = 0
const newId = () => ++_rid
const newRow = (name = ''): ModelRow => ({ id: newId(), name, test: undefined, ctx: '', out: '', cat: '', protocol: '', webSearch: true, searchProbe: undefined })
const resetModelTest = (row: ModelRow): ModelRow => ({
  ...row,
  test: undefined,
  searchProbe: undefined,
  webSearch: row.searchProbe === 'unsupported' ? true : row.webSearch,
})
const reconcileModels = (
  models: ModelRow[],
  nextProtocol: ProviderProtocol,
  connChanged: boolean,
): ModelRow[] => {
  const familyOk = isOpenAiFamily(nextProtocol)
  return models.map((m) => {
    const protocol: '' | ProviderProtocol =
      familyOk && m.protocol && m.protocol !== nextProtocol ? m.protocol : ''
    const updated = protocol !== m.protocol ? { ...m, protocol } : m
    return connChanged || updated !== m ? resetModelTest(updated) : m
  })
}
// 0 = 后端表示「没配 / 没探测到」，UI 一律呈现为空
const numText = (n: number | undefined) => (n ? String(n) : '')

const providerProtocolTag = (p: ProviderProfile): string => {
  const base = p.protocol ?? 'openai'
  const overrides = new Set(Object.values(p.protocols ?? {}).filter((v) => v && v !== base))
  return overrides.size > 0
    ? `${protocolShortLabel(base)} / ${[...overrides].map(protocolShortLabel).join(' / ')}`
    : protocolShortLabel(base)
}

const emptyForm = (): Form => ({
  preset: 'custom', protocol: 'openai', compatibility: 'standard',
  name: '',
  base_url: '',
  api_key: '',
  models: [newRow()],
})

const formFrom = (p: ProviderProfile): Form => {
  const unsupported = new Set(p.web_search_unsupported ?? [])
  const baseProtocol = p.protocol ?? 'openai'
  return {
    id: p.id,
    preset: p.preset ?? 'custom', protocol: baseProtocol, compatibility: p.compatibility ?? 'standard',
    name: p.name,
    base_url: p.base_url,
    api_key: p.api_key,
    models: (p.models.length ? p.models : ['']).map((m) => {
      const override = p.protocols?.[m]
      return {
        ...newRow(m),
        ctx: numText(p.context?.[m]),
        out: numText(p.max_tokens?.[m]),
        cat: p.catalog?.[m] ?? '',
        protocol: isOpenAiFamily(baseProtocol) && override && isOpenAiFamily(override) && override !== baseProtocol ? override : '',
        webSearch: unsupported.has(m) ? false : (p.web_search?.[m] ?? true),
        searchProbe: unsupported.has(m) ? 'unsupported' : undefined,
      }
    }),
  }
}

// 模型提供商面板（设置 → 模型）。两个视图：
//   列表视图：右上角「添加提供商」，下方提供商卡片（模型 chip 可点切换、编辑、删除）。
//   表单视图：添加/编辑——一套连接 + 逐行模型（每行带「测试」与费用提示）。
export function ProvidersPanel({
  gwFor,
  onChanged,
}: {
  gwFor: (id: string) => Gateway | undefined
  onChanged: (machine: string) => void
}) {
  const { t } = useI18n()
  // 方案甲「先选机器」：每台机器各自持有 providers（后端 providers.json）；按机器读写。
  const [machine, setMachine] = useState('local')
  const [profiles, setProfiles] = useState<ProviderProfile[]>([])
  const [active, setActive] = useState<ActiveModel>({ provider: '', model: '' })
  const [classifier, setClassifier] = useState<ModelPointer>({})
  const [titler, setTitler] = useState<ModelPointer>({})
  // 后端兜底值（模型既无用户覆盖也没探测到时实际会用的数）；UI 显示它以免与实跑口径不一致
  const [fallback, setFallback] = useState<ModelLimits>({ context: 0, max_tokens: 0 })
  const [form, setForm] = useState<Form | null>(null) // null = 关闭 provider 表单
  // 待确认删除的供应商：删了连 API Key 与逐模型覆盖一起没，不可撤销，先确认
  const [deleting, setDeleting] = useState<ProviderProfile | null>(null)
  const [picking, setPicking] = useState<PickTarget | null>(null) // 打开模型选择弹窗的用途

  const reload = useCallback(() => {
    let alive = true // 快速切机器：旧机器晚到的响应丢弃（effect 清理置 false）
    gwFor(machine)
      ?.listProviders()
      .then((r) => {
        if (!alive) return
        setProfiles(r.profiles ?? [])
        setActive(r.active ?? { provider: '', model: '' })
        setClassifier(r.classifier ?? {})
        setTitler(r.titler ?? {})
        setFallback(r.fallback ?? { context: 0, max_tokens: 0 })
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [gwFor, machine])

  useConnectedEffect(machine, reload, [reload])

  const gw = gwFor(machine)
  const apply = (r: {
    profiles?: ProviderProfile[]
    active?: ActiveModel
    classifier?: ModelPointer
    titler?: ModelPointer
  }) => {
    setProfiles(r.profiles ?? [])
    setActive(r.active ?? { provider: '', model: '' })
    // 删/改 provider 后端会规范化清掉失效的用途指针，须同步回写避免 UI 陈旧
    setClassifier(r.classifier ?? {})
    setTitler(r.titler ?? {})
    onChanged(machine)
  }
  // 三处「模型用途」的直接设值（空 provider/model = 会话模型 / 跟随会话模型）。
  // 三处「模型用途」的设值只差 gw 方法与回写目标，工厂消掉 .then/onChanged/.catch 三连的重复。
  type PickResp = { active?: ActiveModel; classifier?: ModelPointer; titler?: ModelPointer }
  const makePick =
    (run: (p: string, m: string) => Promise<PickResp> | undefined, apply: (r: PickResp) => void) =>
    (provider: string, model: string) =>
      run(provider, model)
        ?.then((r) => {
          apply(r)
          onChanged(machine)
        })
        .catch((e) => toast.error(errorMessage(e)))
  const pickSession = makePick((p, m) => gw?.setProvider(p, m), (r) => setActive(r.active ?? { provider: '', model: '' }))
  const pickClassifier = makePick((p, m) => gw?.setClassifier(p, m), (r) => setClassifier(r.classifier ?? {}))
  const pickTitler = makePick((p, m) => gw?.setTitler(p, m), (r) => setTitler(r.titler ?? {}))
  // 成功才关表单；失败（断线 / 写盘失败）保留表单并提示，别把填好的 API Key 等丢掉
  const onSave = (draft: Partial<ProviderProfile>) =>
    gw
      ?.saveProvider(draft)
      .then((r) => {
        apply(r)
        setForm(null)
      })
      .catch((e) => toast.error(errorMessage(e)))
  const onDelete = (id: string) => gw?.deleteProvider(id).then(apply).catch(() => {})
  const onTest = (baseUrl: string, apiKey: string, model: string, connection: Connection, probeWebSearch?: boolean): Promise<TestResult> =>
    gw?.testProvider(baseUrl, apiKey, model, connection, probeWebSearch) ??
    Promise.resolve({ ok: false, error: t('sidebar.disconnected') })
  // useCallback：CatalogBadge 的搜索 effect 以它为依赖，每次渲染换引用会让搜索反复重发
  const onSearchCatalog = useCallback(
    (query: string) => gw?.searchCatalog(query).then((r) => r.entries ?? []) ?? Promise.resolve([]),
    [gw],
  )
  // 编辑中的 profile：三张按模型的表都取自它，查一次而非每个 prop 各查一遍
  const editingProfile = form ? profiles.find((p) => p.id === form.id) : undefined

  // 用途行悬停提示：跨 provider 同名模型时用「provider · model」区分（无指向则不提示）
  const pointerTitle = (p: ModelPointer) => {
    if (!p.provider) return undefined
    const name = profiles.find((x) => x.id === p.provider)?.name ?? p.provider
    return `${name} · ${p.model}`
  }

  // 三行「模型用途」的数据表：会话模型无「跟随」项（allowFollow=false），标题/分类器有。
  const usages: Array<{
    label: string
    hint: string
    pointer: ModelPointer
    fallback: string
    allowFollow: boolean
    onPick: (provider: string, model: string) => void
  }> = [
    { label: t('providers.sessionModel'), hint: t('providers.sessionModelHint'), pointer: active, fallback: t('providers.pickNone'), allowFollow: false, onPick: pickSession },
    { label: t('titler.title'), hint: t('titler.desc'), pointer: titler, fallback: t('pointer.follow'), allowFollow: true, onPick: pickTitler },
    { label: t('classifier.title'), hint: t('classifier.desc'), pointer: classifier, fallback: t('pointer.follow'), allowFollow: true, onPick: pickClassifier },
  ]

  return (
    <div>
      <MachineScope value={machine} onChange={setMachine}>
      <SectionGroup>
      <Section
        title={t('providers.title')}
        action={
          <Button variant="outline" size="sm" onClick={() => setForm(emptyForm())}>
            <Plus />
            {t('common.add')}
          </Button>
        }
      >
        {profiles.length === 0 ? (
          <Empty>{t('providers.none')}</Empty>
        ) : (
          <div className="space-y-2">
            {profiles.map((p) => (
              <EntityCard
                key={p.id}
                icon={<ProviderLogo preset={p.preset} compatibility={p.compatibility} size={18} />}
                title={p.name}
                meta={<Pill tag>{providerProtocolTag(p)}</Pill>}
                subtitle={
                  <span className="font-mono">
                    {p.base_url} · {t('providers.modelCount', { n: p.models.length })}
                  </span>
                }
                subtitleTitle={p.base_url}
                actions={
                  <>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => setForm(formFrom(p))}
                      aria-label={t('providers.edit')}
                      className="text-muted-foreground"
                    >
                      <SquarePen />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => setDeleting(p)}
                      aria-label={t('common.delete')}
                      className="text-muted-foreground hover:text-error"
                    >
                      <Trash2 />
                    </Button>
                  </>
                }
              />
            ))}
          </div>
        )}
      </Section>

      {/* 模型用途：会话模型 / 标题 / 分类器三处都是「当前值 + 更改」，点更改弹出选择框。无 provider 不渲染 */}
      {profiles.length > 0 && (
        <Section title={t('providers.usage')}>
          {usages.map((u) => (
            <UsageRow
              key={u.label}
              label={u.label}
              hint={u.hint}
              value={u.pointer.model || u.fallback}
              valueTitle={pointerTitle(u.pointer)}
              muted={!u.pointer.model}
              onChange={() =>
                setPicking({ title: u.label, current: u.pointer, allowFollow: u.allowFollow, onPick: u.onPick })
              }
            />
          ))}
        </Section>
      )}
      </SectionGroup>
      </MachineScope>

      {deleting && (
        <ConfirmDialog
          icon={<AlertTriangle size={17} className="text-error" />}
          title={t('providers.deleteTitle', { name: deleting.name })}
          message={t('providers.deleteMessage')}
          onConfirm={() => {
            onDelete(deleting.id)
            setDeleting(null)
          }}
          onCancel={() => setDeleting(null)}
        />
      )}

      {form && (
        <ProviderForm
          initial={form}
          probe={editingProfile?.probe ?? {}}
          match={editingProfile?.match ?? {}}
          savedCatalog={editingProfile?.catalog ?? {}}
          fallback={fallback}
          onTest={onTest}
          onSearchCatalog={onSearchCatalog}
          onSubmit={onSave}
          onCancel={() => setForm(null)}
        />
      )}

      {picking && (
        <ModelPickerModal
          target={picking}
          profiles={profiles}
          onPick={(provider, model) => {
            picking.onPick(provider, model)
            setPicking(null)
          }}
          onClose={() => setPicking(null)}
        />
      )}
    </div>
  )
}

// 一处「模型用途」的当前值 + 状态；点「更改」打开 ModelPickerModal。
type PickTarget = {
  title: string
  current: ModelPointer
  allowFollow: boolean
  onPick: (provider: string, model: string) => void
}

// 一行「模型用途」：label/说明在左，当前值 + 更改在右。
// valueTitle：悬停显示「provider · model」，用于区分跨 provider 的同名模型。
function UsageRow({
  label,
  hint,
  value,
  valueTitle,
  muted,
  onChange,
}: {
  label: string
  hint: string
  value: string
  valueTitle?: string
  muted: boolean
  onChange: () => void
}) {
  const { t } = useI18n()
  return (
    <Row label={label} hint={hint}>
      <div className="flex items-center gap-2.5">
        <span
          title={valueTitle}
          className={`max-w-40 truncate text-xs ${muted ? 'text-muted-foreground' : 'text-ink'}`}
        >
          {value}
        </span>
        <Button variant="outline" size="sm" onClick={onChange}>
          {t('common.change')}
        </Button>
      </div>
    </Row>
  )
}

// 模型选择弹窗：搜索 + 按 provider 分组的模型列表；用途指针（标题/分类器）含「跟随会话模型」。
// 选中即回调并关闭；会话模型无「跟随」项（allowFollow=false）。
function ModelPickerModal({
  target,
  profiles,
  onPick,
  onClose,
}: {
  target: PickTarget
  profiles: ProviderProfile[]
  onPick: (provider: string, model: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [q, setQ] = useState('')
  const ql = q.trim().toLowerCase()
  const following = !target.current.provider

  return (
    <FormModal onClose={onClose} title={target.title} className="sm:max-w-sm">
      <TextInput
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder={t('providers.searchModel')}
        className="mb-2.5"
      />

      {target.allowFollow && (
        <button
          onClick={() => onPick('', '')}
          className={`mb-1.5 flex w-full items-center gap-2 rounded-xl border border-dashed px-3 py-2.5 text-left transition ${
            following ? 'border-primary/40 bg-primary/5' : 'border-line/50 hover:bg-canvas/60'
          }`}
        >
          <span className={following ? 'lumi-orb lumi-orb-idle shrink-0' : 'size-2 shrink-0 rounded-full bg-muted-foreground/40'} />
          <span className="min-w-0 flex-1">
            <span className="block text-[13px]">{t('pointer.follow')}</span>
            <span className="block text-[11px] text-muted-foreground">{t('pointer.followHint')}</span>
          </span>
          {following && <Check size={14} className="shrink-0 text-primary" />}
        </button>
      )}

      <div className="space-y-0.5">
        {profiles.map((p) => {
          const models = p.models.filter((m) => m.toLowerCase().includes(ql))
          if (!models.length) return null
          return (
            <div key={p.id}>
              <div className="flex items-center gap-1.5 px-1 pt-2.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                <ProviderLogo preset={p.preset} compatibility={p.compatibility} size={13} className="text-ink" />
                <span className="truncate">{p.name}</span>
              </div>
              {models.map((m) => {
                const on = target.current.provider === p.id && target.current.model === m
                return (
                  <button
                    key={m}
                    onClick={() => onPick(p.id, m)}
                    className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[13px] transition hover:bg-line/30 ${
                      on ? 'text-primary' : 'text-ink'
                    }`}
                  >
                    <Check size={14} className={`shrink-0 ${on ? 'text-primary' : 'opacity-0'}`} />
                    <span className="min-w-0 truncate">{m}</span>
                  </button>
                )
              })}
            </div>
          )
        })}
      </div>
    </FormModal>
  )
}

function ProviderForm({
  initial,
  probe,
  match,
  savedCatalog,
  fallback,
  onTest,
  onSearchCatalog,
  onSubmit,
  onCancel,
}: {
  initial: Form
  probe: Record<string, ModelLimits>
  match: Record<string, CatalogMatch>
  savedCatalog: Record<string, string>
  fallback: ModelLimits
  onTest: (baseUrl: string, apiKey: string, model: string, connection: Connection, probeWebSearch?: boolean) => Promise<TestResult>
  onSearchCatalog: (query: string) => Promise<CatalogEntry[]>
  onSubmit: (draft: Connection & {
    preset: string
    id?: string
    name: string
    base_url: string
    api_key: string
    models: string[]
    protocols: Record<string, ProviderProtocol>
    context: Record<string, number>
    max_tokens: Record<string, number>
    catalog: Record<string, string>
    web_search: Record<string, boolean>
    web_search_unsupported: string[]
  }) => void
  onCancel: () => void
}) {
  const { t } = useI18n()
  // 草稿存本组件本地（与 FeishuForm/RemoteForm 一致）：键入不再 setState 到父级、避免整页重渲染。
  const [form, setForm] = useState<Form>(initial)
  const currentForm = useRef(form)
  currentForm.current = form
  const editing = form.id != null
  const [selecting, setSelecting] = useState(!editing)
  const pickPreset = (preset: typeof providerPresets[number]) => {
    setForm({
      ...emptyForm(),
      id: form.id,
      preset: preset.id,
      name: preset.name,
      base_url: preset.base_url,
      protocol: preset.protocol,
      compatibility: preset.compatibility,
      models: [newRow(preset.model)],
    })
    setSelecting(false)
  }
  const switchPreset = (nextPresetId: string) => {
    setForm((f) => {
      const next = switchPresetState(
        {
          preset: f.preset,
          name: f.name,
          base_url: f.base_url,
          protocol: f.protocol,
          compatibility: f.compatibility,
          modelNames: f.models.map((m) => m.name),
        },
        nextPresetId,
      )
      const connChanged =
        next.protocol !== f.protocol ||
        next.compatibility !== f.compatibility ||
        next.base_url !== f.base_url
      const models =
        next.defaultModel !== undefined
          ? [newRow(next.defaultModel)]
          : reconcileModels(f.models, next.protocol, connChanged)
      return {
        ...f,
        preset: next.preset,
        name: next.name,
        base_url: next.base_url,
        protocol: next.protocol,
        compatibility: next.compatibility,
        models,
      }
    })
  }
  // 去重：同名模型会在选择弹窗里造成重复 key + 双高亮，保存时按名去重
  const validModels = [...new Set(form.models.map((m) => m.name.trim()).filter(Boolean))]
  // 提供商名称、Base URL（必填）、至少一个模型
  const canSave = !!form.name.trim() && !!form.base_url.trim() && validModels.length > 0

  const updateModel = (id: number, fn: (m: ModelRow) => ModelRow) =>
    setForm((f) => ({ ...f, models: f.models.map((m) => (m.id === id ? fn(m) : m)) }))
  const patchModel = (id: number, patch: Partial<ModelRow>) =>
    updateModel(id, (m) => ({ ...m, ...patch }))
  const addModel = () => setForm((f) => ({ ...f, models: [...f.models, newRow()] }))
  const removeModel = (id: number) =>
    setForm((f) => ({ ...f, models: f.models.length > 1 ? f.models.filter((m) => m.id !== id) : f.models }))

  const activePreset = findPreset(form.preset)
  const presetEndpoints = activePreset?.endpoints && activePreset.endpoints.length > 1 ? activePreset.endpoints : undefined
  const allowModelProtocol = isOpenAiFamily(form.protocol)

  const changeProtocol = (protocol: ProviderProtocol) => {
    setForm((f) => {
      if (f.protocol === protocol) return f
      const compatibility = resolveCompatibility(protocol, f.compatibility, f.preset)
      const base_url = nextBaseUrlForProtocol(f.preset, f.protocol, protocol, f.base_url)
      return {
        ...f,
        protocol,
        compatibility,
        base_url,
        models: reconcileModels(f.models, protocol, true),
      }
    })
  }

  const rowConnection = (row: ModelRow) =>
    effectiveConnection(form.protocol, form.compatibility, allowModelProtocol ? row.protocol : '')

  const testModel = async (row: ModelRow) => {
    const name = row.name.trim()
    if (!name || row.test === 'testing') return
    const conn = rowConnection(row)
    const shouldProbe = supportsBuiltinSearch(conn.protocol, conn.compatibility) && (row.webSearch || row.searchProbe === 'unsupported')
    patchModel(row.id, { test: 'testing' })
    const applyTest = (test: TestResult) => {
      const current = currentForm.current
      const curRow = current.models.find((m) => m.id === row.id)
      if (current.base_url !== form.base_url || current.api_key !== form.api_key ||
          current.protocol !== form.protocol || current.compatibility !== form.compatibility ||
          !curRow || curRow.name.trim() !== name || curRow.protocol !== row.protocol) return
      const patch: Partial<ModelRow> = { test }
      if (test.ok && shouldProbe && typeof test.web_search === 'boolean') {
        patch.searchProbe = test.web_search ? 'supported' : 'unsupported'
        patch.webSearch = test.web_search
      }
      patchModel(row.id, patch)
    }
    try {
      const r = await onTest(
        form.base_url.trim(),
        form.api_key.trim(),
        name,
        conn,
        shouldProbe,
      )
      applyTest(r)
    } catch {
      applyTest({ ok: false, error: t('providers.requestFailed') })
    }
  }

  // 按模型的覆盖表：空模型名与 keep 判否的值一律不进表 = 该模型跟随自动值。
  // 各覆盖表共用同一个空名过滤，确保同一次 save_provider 对「哪些行算数」口径一致。
  const overrideMap = <V,>(pick: (r: ModelRow) => V, keep: (v: V) => boolean) =>
    Object.fromEntries(
      form.models.map((r) => [r.name.trim(), pick(r)] as const).filter(([name, v]) => name && keep(v)),
    )
  // 必须就地取整：后端 int() 会把 128.9 截成 128，一个 128 token 的窗口能让压缩每轮触发
  const limitMap = (pick: (r: ModelRow) => string) =>
    overrideMap(
      (r) => Math.round(Number(pick(r).trim())),
      (n) => Number.isFinite(n) && n > 0,
    )

  const submit = () => {
    if (!canSave) return
    const protocols: Record<string, ProviderProtocol> = {}
    const webSearch: Record<string, boolean> = {}
    const webSearchUnsupported = new Set<string>()
    for (const r of form.models) {
      const name = r.name.trim()
      if (!name) continue
      const conn = rowConnection(r)
      if (conn.protocol !== form.protocol) protocols[name] = conn.protocol
      else delete protocols[name]
      if (supportsBuiltinSearch(conn.protocol, conn.compatibility)) {
        const unsupported = r.searchProbe === 'unsupported'
        webSearch[name] = unsupported ? false : r.webSearch
        if (unsupported) webSearchUnsupported.add(name)
        else webSearchUnsupported.delete(name)
      } else {
        delete webSearch[name]
        webSearchUnsupported.delete(name)
      }
    }
    onSubmit({
      id: form.id,
      preset: form.preset, protocol: form.protocol, compatibility: form.compatibility,
      name: form.name.trim(),
      base_url: form.base_url.trim(),
      api_key: form.api_key.trim(),
      models: validModels,
      protocols,
      context: limitMap((r) => r.ctx),
      max_tokens: limitMap((r) => r.out),
      // 空串不进表 = 该模型恢复自动匹配（与 limitMap 的 0 同义）
      catalog: overrideMap((r) => r.cat.trim(), Boolean),
      web_search: webSearch,
      web_search_unsupported: [...webSearchUnsupported],
    })
  }

  const footer = (
    <>
      <div className="flex-1" />
      <Button variant="ghost" onClick={onCancel}>
        {t('common.cancel')}
      </Button>
      {!selecting && <Button onClick={submit} disabled={!canSave}>
        {editing ? t('common.save') : t('common.add')}
      </Button>}
    </>
  )

  return (
    <FormModal
      onClose={onCancel}
      title={selecting ? t('providers.choose') : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="group -ml-2 inline-flex max-w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition hover:bg-ink/[0.08] data-[state=open]:bg-ink/[0.08] focus-visible:outline-2 focus-visible:outline-primary"
            >
              <ProviderLogo preset={form.preset} compatibility={form.compatibility} size={18} />
              <span className="truncate">
                {form.preset === 'custom' ? t('providers.custom') : activePreset?.name ?? form.name}
              </span>
              <ChevronDown
                size={15}
                className="shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180"
              />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            {providerPresets.filter((p) => p.id !== 'custom').map((preset) => (
              <DropdownMenuItem key={preset.id} onClick={() => switchPreset(preset.id)}>
                <ProviderLogo preset={preset.id} size={15} className="text-ink" />
                <span className="flex-1 truncate">{preset.name}</span>
                <Check className={preset.id === form.preset ? 'text-primary' : 'opacity-0'} />
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => switchPreset('custom')}>
              <ProviderLogo preset="custom" size={15} className="text-ink" />
              <span className="flex-1 truncate">{t('providers.custom')}</span>
              <Check className={form.preset === 'custom' ? 'text-primary' : 'opacity-0'} />
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      description={selecting ? t('providers.chooseHint') : t('providers.connectHint')}
      className="sm:max-w-[560px]"
      footer={footer}
    >
      {selecting ? <div className="grid grid-cols-2 gap-2.5">
        {providerPresets.map(preset => <button
          key={preset.id} type="button" onClick={() => pickPreset(preset)}
          className={cn('flex h-14 items-center gap-3 rounded-lg border border-line bg-canvas px-3 text-left text-sm hover:bg-surface focus-visible:outline-2 focus-visible:outline-primary', preset.id === 'custom' && 'col-span-2 h-12')}
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-line bg-panel text-ink">
            <ProviderLogo preset={preset.id} size={16} fallback="plus" />
          </span>
          <span>{preset.id === 'custom' ? t('providers.custom') : preset.name}</span>
          <ChevronRight size={14} className="ml-auto text-muted-foreground" />
        </button>)}
      </div> : <div className="space-y-4">
        {form.preset === 'custom' ? (
          <Field label={t('providers.protocol')}>
            <NativeSelect className="w-full" value={form.protocol} onChange={(e) => changeProtocol(e.target.value as ProviderProtocol)}>
              {protocolOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </NativeSelect>
          </Field>
        ) : presetEndpoints ? (
          <Field
            label={
              <span className="flex items-center justify-between gap-2">
                <span>{t('providers.protocol')}</span>
                {!presetEndpoints.some((e) => e.protocol === form.protocol) && (
                  <span className="text-[11px] text-primary">
                    {t('providers.protocolCustomInAdvanced', { protocol: protocolFullLabel(form.protocol) })}
                  </span>
                )}
              </span>
            }
          >
            <SegmentedControl
              className="w-full align-top [&>button]:flex-1 [&>button]:justify-center"
              value={form.protocol}
              onChange={changeProtocol}
              options={presetEndpoints.map((ep) => ({ val: ep.protocol, label: ep.label }))}
            />
          </Field>
        ) : null}
        <Field label={t('providers.name')}>
          <TextInput value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder={t('providers.namePlaceholder')} />
        </Field>
        <Field label={t('providers.baseUrl')}>
          <TextInput value={form.base_url} onChange={(e) => setForm((f) => ({ ...f, base_url: e.target.value, models: f.models.map(resetModelTest) }))} placeholder={t('providers.baseUrlPlaceholder')} />
        </Field>
        <Field label={t('providers.apiKey')}>
          <SecretInput value={form.api_key} onChange={(e) => setForm((f) => ({ ...f, api_key: e.target.value, models: f.models.map(resetModelTest) }))} placeholder="sk-…" />
        </Field>

        <div>
          <div className="text-xs text-muted-foreground mb-1.5">{t('providers.models')}</div>
          <div className="space-y-1.5">
            {form.models.map((row) => {
              const conn = rowConnection(row)
              return (
                <ModelRowEditor
                  key={row.id}
                  row={row}
                  canRemove={form.models.length > 1}
                  providerProtocol={form.protocol}
                  allowModelProtocol={allowModelProtocol}
                  supportsWebSearch={supportsBuiltinSearch(conn.protocol, conn.compatibility)}
                  probe={probe[row.name.trim()]}
                  match={match[row.name.trim()]}
                  saved={savedCatalog[row.name.trim()] ?? ''}
                  fallback={fallback}
                  onChange={(v) => updateModel(row.id, (m) => resetModelTest({ ...m, name: v }))}
                  onProtocolChange={(next) =>
                    updateModel(row.id, (m) => resetModelTest({ ...m, protocol: next === form.protocol ? '' : next }))
                  }
                  onPatch={(patch) => patchModel(row.id, patch)}
                  onTest={() => testModel(row)}
                  onSearchCatalog={onSearchCatalog}
                  onRemove={() => removeModel(row.id)}
                />
              )
            })}
          </div>
          <Button variant="ghost" size="xs" onClick={addModel} className="mt-2 text-muted-foreground">
            <Plus />
            {t('providers.addModel')}
          </Button>
        </div>
        {(() => {
          const compatOpts = compatibilityOptions[form.protocol] ?? []
          const showProtoInAdv = form.preset !== 'custom'
          const showCompatInAdv = compatOpts.length > 1
          if (!showProtoInAdv && !showCompatInAdv) return null
          const compatLabel = compatOpts.find(([v]) => v === form.compatibility)?.[1] ?? form.compatibility
          return (
            <details className="border-t border-line pt-3">
              <summary className="flex cursor-pointer items-center justify-between text-xs text-muted-foreground">
                <span>{t('providers.advanced')}</span>
                <span className="font-mono text-[11px] opacity-80">
                  {protocolShortLabel(form.protocol)}{compatLabel ? ` · ${compatLabel}` : ''}
                </span>
              </summary>
              <div className="mt-3 space-y-3">
                {showProtoInAdv && (
                  <Field label={t('providers.protocol')}>
                    <NativeSelect className="w-full" value={form.protocol} onChange={(e) => changeProtocol(e.target.value as ProviderProtocol)}>
                      {protocolOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </NativeSelect>
                  </Field>
                )}
                {showCompatInAdv && (
                  <div>
                    <Field label={t('providers.compatibility')}>
                      <NativeSelect className="w-full" value={form.compatibility} disabled={!form.protocol} onChange={(e) => setForm((f) => ({ ...f, compatibility: e.target.value, models: f.models.map(resetModelTest) }))}>
                        {compatOpts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </NativeSelect>
                    </Field>
                    <p className="mt-1.5 text-[11px] text-muted-foreground">{t('providers.compatibilityHint')}</p>
                  </div>
                )}
              </div>
            </details>
          )
        })()}
      </div>}
    </FormModal>
  )
}

// 单个模型行：名称输入 + 测试（就地显示结果，可重测）+ 目录映射徽标 + (?) 费用提示
// + 限制展开 + 删除
function ModelRowEditor({
  row,
  canRemove,
  providerProtocol,
  allowModelProtocol,
  supportsWebSearch,
  probe,
  match,
  saved,
  fallback,
  onChange,
  onProtocolChange,
  onPatch,
  onTest,
  onSearchCatalog,
  onRemove,
}: {
  row: ModelRow
  canRemove: boolean
  providerProtocol: ProviderProtocol
  allowModelProtocol: boolean
  supportsWebSearch: boolean
  probe?: ModelLimits
  match?: CatalogMatch
  saved: string
  fallback: ModelLimits
  onChange: (v: string) => void
  onProtocolChange: (v: '' | ProviderProtocol) => void
  onPatch: (patch: Partial<ModelRow>) => void
  onTest: () => void
  onSearchCatalog: (query: string) => Promise<CatalogEntry[]>
  onRemove: () => void
}) {
  const { t } = useI18n()
  const r = row.test
  const protocolOverridden = allowModelProtocol && Boolean(row.protocol && row.protocol !== providerProtocol)
  const overridden = !!row.ctx.trim() || !!row.out.trim() || protocolOverridden
  // 有覆盖值时默认展开：藏起用户自己配过的数值比省一行空间更糟
  const [open, setOpen] = useState(overridden)
  return (
    <div>
      <div className="flex items-center gap-2">
        <TextInput
          value={row.name}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('providers.modelPlaceholder')}
          className="flex-1 min-w-0 h-8"
        />

        {r === 'testing' ? (
          <span className="shrink-0 flex items-center gap-1 text-xs text-muted-foreground">
            <Loader2 size={13} className="animate-spin" />
            {t('providers.testing')}
          </span>
        ) : r && r.ok ? (
          <button onClick={onTest} className="shrink-0 flex items-center gap-1 text-xs text-success" title={t('providers.test')}>
            <Check size={13} />
            {t('providers.ok')}
          </button>
        ) : r && !r.ok ? (
          <button onClick={onTest} className="shrink-0 flex items-center gap-1 max-w-28 text-xs text-error" title={r.error}>
            <X size={13} className="shrink-0" />
            <span className="truncate">{r.error}</span>
          </button>
        ) : (
          <Button variant="outline" size="xs" onClick={onTest} disabled={!row.name.trim()} className="shrink-0">
            {t('providers.test')}
          </Button>
        )}

        <CatalogBadge
          model={row.name.trim()}
          pinned={row.cat}
          saved={saved}
          match={match}
          onSearch={onSearchCatalog}
          onPick={(id) => onPatch({ cat: id })}
        />

        {protocolOverridden && row.protocol && (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            title={t('providers.modelProtocol')}
            className="shrink-0 h-5 px-1.5 rounded-full border border-primary/40 bg-primary/10 text-[10.5px] font-medium text-primary transition hover:bg-primary/15"
          >
            {protocolShortLabel(row.protocol)}
          </button>
        )}

        {supportsWebSearch && (
          <WebSearchToggle
            row={row}
            onToggle={() => onPatch({ webSearch: !row.webSearch })}
          />
        )}

        {/* 费用提示：悬停 (?) 展开（Radix Tooltip，Portal 渲染不被裁剪） */}
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="shrink-0 grid place-items-center cursor-help">
              <HelpCircle size={14} className="text-muted-foreground/50 hover:text-muted-foreground" />
            </span>
          </TooltipTrigger>
          <TooltipContent className="max-w-56">{t('providers.costHint')}</TooltipContent>
        </Tooltip>

        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() => setOpen(!open)}
          aria-label={t('providers.limitsTitle')}
          title={t('providers.limitsTitle')}
          className={`shrink-0 ${open || overridden ? 'text-primary' : 'text-muted-foreground'}`}
        >
          <SlidersHorizontal />
        </Button>

        <Button
          variant="ghost"
          size="icon-xs"
          onClick={onRemove}
          disabled={!canRemove}
          aria-label={t('providers.removeModel')}
          className="shrink-0 text-muted-foreground hover:text-error"
        >
          <Trash2 />
        </Button>
      </div>
      {open && (
        <div className={cn('mt-1 space-y-2.5 px-3 py-2.5', CARD_L3)}>
          {allowModelProtocol && (() => {
            const altProtocol: ProviderProtocol = providerProtocol === 'responses' ? 'openai' : 'responses'
            return (
              <div>
                <div className="text-[11px] text-muted-foreground mb-1">{t('providers.modelProtocol')}</div>
                <SegmentedControl
                  className="w-full align-top [&>button]:flex-1 [&>button]:justify-center [&>button]:text-xs"
                  value={protocolOverridden ? altProtocol : ''}
                  onChange={onProtocolChange}
                  options={[
                    { val: '', label: t('providers.modelProtocolFollow', { protocol: protocolShortLabel(providerProtocol) }) },
                    { val: altProtocol, label: protocolShortLabel(altProtocol) },
                  ]}
                />
                <p className="mt-1 text-[10.5px] text-muted-foreground">{t('providers.modelProtocolHint')}</p>
              </div>
            )
          })()}
          <div className="grid grid-cols-2 gap-2.5">
            <LimitField
              label={t('providers.contextWindow')}
              value={row.ctx}
              probe={probe?.context}
              fallback={fallback.context}
              warn={t('providers.contextWarn')}
              onChange={(v) => onPatch({ ctx: v })}
            />
            <LimitField
              label={t('providers.maxTokens')}
              value={row.out}
              probe={probe?.max_tokens}
              fallback={fallback.max_tokens}
              warn={t('providers.maxTokensWarn')}
              onChange={(v) => onPatch({ out: v })}
            />
          </div>
        </div>
      )}
    </div>
  )
}

function WebSearchToggle({ row, onToggle }: { row: ModelRow; onToggle: () => void }) {
  const { t } = useI18n()
  const probing = row.test === 'testing' && (row.webSearch || row.searchProbe === 'unsupported')
  const unsupported = row.searchProbe === 'unsupported'
  const verified = row.searchProbe === 'supported' && row.webSearch
  const label = probing
    ? t('providers.webSearchProbing')
    : unsupported
      ? t('providers.webSearchUnsupported')
      : verified
        ? t('providers.webSearchSupported')
        : t(row.webSearch ? 'providers.webSearchOn' : 'providers.webSearchOff')

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {!probing && unsupported ? (
          <span
            role="img"
            aria-label={label}
            aria-disabled="true"
            className="shrink-0 size-6 rounded-md inline-grid place-items-center border border-dashed border-line/90 bg-ink/[0.04] text-muted-foreground/60 cursor-not-allowed"
          >
            <GlobeOff size={14} />
          </span>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={probing}
            onClick={onToggle}
            aria-pressed={row.webSearch}
            aria-label={label}
            className={cn(
              'relative shrink-0',
              probing && 'text-primary bg-primary/10 animate-pulse',
              !probing && row.webSearch && 'text-primary bg-primary/12 hover:bg-primary/18 hover:text-primary',
              !probing && !row.webSearch && 'text-muted-foreground/55 hover:text-ink',
            )}
          >
            <Globe />
            {verified && (
              <span
                aria-hidden="true"
                className="absolute right-0.5 bottom-0.5 size-[5px] rounded-full bg-success ring-[1.5px] ring-panel"
              />
            )}
          </Button>
        )}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

type BadgeKind = CatalogMatch['kind'] | 'pending'

// 一态一行：边框/文字色、圆点、悬停解释三者永远一起改，拆成三张表必然漏改其一。
type DotSpec = { tone?: StatusTone; color?: string; pulse?: boolean }
const BADGE: Record<BadgeKind, { tone: string; dot: DotSpec; hint: string }> = {
  manual: { tone: 'border-info/45 text-info', dot: { color: 'var(--color-info)' }, hint: 'providers.catalogKindManual' },
  exact: { tone: 'border-line text-muted-foreground', dot: { tone: 'ok' }, hint: 'providers.catalogKindExact' },
  fuzzy: { tone: 'border-primary/45 text-primary', dot: { tone: 'warn', pulse: true }, hint: 'providers.catalogKindFuzzy' },
  none: { tone: 'border-error/45 text-error', dot: { tone: 'error' }, hint: 'providers.catalogKindNone' },
  stale: { tone: 'border-error/45 text-error', dot: { tone: 'error', pulse: true }, hint: 'providers.catalogKindStale' },
  pending: { tone: 'border-line text-muted-foreground/70', dot: { tone: 'idle' }, hint: 'providers.catalogKindPending' },
}

// 徽标状态。草稿与已存值不同 = 后端 match 是按旧值算的，只能显示乐观态；两者一致时
// match 就是运行时解析真相（含 stale：指定的条目已不在目录里，后端已判定并下发）。
const badgeKind = (pinned: string, saved: string, match?: CatalogMatch): BadgeKind =>
  pinned !== saved ? (pinned ? 'manual' : 'pending') : (match?.kind ?? 'pending')

// 目录映射徽标：常驻显示「这个模型名被解析成了目录里的谁」，点开可手动指定。
//
// 常驻而非藏进展开面板，是因为匹错这件事此前完全静默——代理别名（plan-glm-5.2）在
// models.dev 里没有同名条目，靠字符相似度猜出一个来源，猜错则上下文窗口、输出上限、
// 思考档位一起取自另一个模型，而界面上看不出发生过这件事。
//
// 四态里只有 fuzzy（猜的）报警：其余三态安静，否则每个代理别名都亮一下，警示很快
// 就没人看了。pinned（用户指定）优先于后端 match——它在表单里即时生效，无需先保存。
function CatalogBadge({
  model,
  pinned,
  saved,
  match,
  onSearch,
  onPick,
}: {
  model: string
  pinned: string
  // 保存过的指定值。match 是后端**上次保存时**算的，只有拿它与 pinned 比对，才能
  // 分清「本地刚改还没保存」（match 陈旧、按 pinned 显示）与「后端没认这个指定」
  // （两者一致却没变成 manual = 目录里没有该条目，运行时其实在回落自动匹配）。
  saved: string
  match?: CatalogMatch
  onSearch: (query: string) => Promise<CatalogEntry[]>
  onPick: (id: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [entries, setEntries] = useState<CatalogEntry[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  const localEdit = pinned !== saved // 本地改过还没保存 → 后端 match 按旧值算，不可信
  const kind = badgeKind(pinned, saved, match)
  const shown = pinned || (localEdit ? '' : match?.id) || ''

  // Radix 打开时把焦点给第一个菜单项，抢回给搜索框（下一帧，等它focus完）
  useEffect(() => {
    if (open) requestAnimationFrame(() => inputRef.current?.focus())
  }, [open])

  // 打开即用模型名预搜一次：想改映射的人要找的几乎必然是同名系列
  useEffect(() => {
    if (!open) return
    let dropped = false
    const run = () =>
      onSearch(query.trim() || model)
        .then((r) => !dropped && setEntries(r))
        .catch(() => !dropped && setEntries([]))
    // 防抖只针对击键。刚打开（query 为空）没有下一次击键可等，再等 160ms 就是让
    // 用户对着空列表干看——后端一次搜索仅 0.1ms 级。
    if (!query) {
      run()
      return () => {
        dropped = true
      }
    }
    const timer = setTimeout(run, 160)
    return () => {
      dropped = true
      clearTimeout(timer)
    }
  }, [open, query, model, onSearch])

  const { tone, dot, hint } = BADGE[kind]
  const label = shown || t(kind === 'none' ? 'providers.catalogNone' : 'providers.catalogPending')

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={!model}
          title={`${t('providers.catalogTitle')} — ${t(hint)}`}
          className={`shrink-0 flex items-center gap-1.5 h-6 max-w-44 px-2 rounded-full border bg-ink/5 text-[11px] transition hover:bg-ink/10 disabled:opacity-40 ${tone}`}
        >
          <StatusDot {...dot} className="size-[5px]" />
          <span className="truncate tabular-nums">{label}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 p-0">
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          // Radix 的字母键 typeahead 会抢走输入；停在这里让搜索框正常打字，
          // 上下键仍冒泡出去用于在结果间移动。
          onKeyDown={(e) => e.key.length === 1 && e.stopPropagation()}
          placeholder={t('providers.catalogSearch')}
          className="lumi-popover-search outline-none placeholder:text-muted-foreground"
        />
        <div className="max-h-60 overflow-y-auto p-1">
          {entries.length === 0 ? (
            <div className="px-3 py-4 text-center text-[11px] text-muted-foreground">
              {t('providers.catalogEmpty')}
            </div>
          ) : (
            entries.map((e) => (
              <DropdownMenuItem
                key={e.id}
                onSelect={() => onPick(e.id)}
                className="gap-2 text-xs cursor-pointer"
              >
                <Check size={13} className={`shrink-0 ${e.id === shown ? 'text-primary' : 'opacity-0'}`} />
                <span className="flex-1 min-w-0 truncate tabular-nums">{e.id}</span>
                <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                  {fmtTokensFull(e.context)} · {t('providers.catalogLevels', { n: e.levels.length })}
                </span>
              </DropdownMenuItem>
            ))
          )}
        </div>
        {!!pinned && (
          <DropdownMenuItem
            onSelect={() => onPick('')}
            className="border-t border-line/60 rounded-none text-[11px] text-muted-foreground cursor-pointer"
          >
            {t('providers.catalogAuto')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// 单个限制输入：占位符即探测值（未探测到则显示兜底值），下方一行说明当前取的是谁的值。
// 填得比探测值大时就地警示——猜高了上下文会该压不压撞 PTL、输出上限会被服务端 400。
// probe 语义三态：undefined = 模型还没保存过（后端未探测）、0 = 探测过但目录里没有、>0 = 探测值。
function LimitField({
  label,
  value,
  probe,
  fallback,
  warn,
  onChange,
}: {
  label: string
  value: string
  probe?: number
  fallback: number
  warn: string
  onChange: (v: string) => void
}) {
  const { t } = useI18n()
  const n = Number(value.trim())
  const set = !!value.trim() && Number.isFinite(n) && n > 0
  const over = set && !!probe && n > probe
  // 状态行的文案与色调同源：分开写会在新增状态时漏改其中一半。按 已填 → 未保存 →
  // 探测到 → 探测不到 的顺序，与 probe 的三态声明顺序一致。
  const hint = set
    ? { text: t('providers.limitSet'), missing: false }
    : probe === undefined
      ? { text: t('providers.limitPending'), missing: false }
      : probe
        ? { text: t('providers.limitProbe', { n: fmtTokensFull(probe) }), missing: false }
        : { text: t('providers.limitFallback', { n: fmtTokensFull(fallback) }), missing: true }
  return (
    <Field
      label={label}
      hint={
        <>
          <span className={hint.missing ? 'text-error/85' : undefined}>{hint.text}</span>
          {over && <div className="mt-1 text-primary">{warn}</div>}
        </>
      }
    >
      <TextInput
        type="number"
        min={1}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={fmtTokensFull(probe || fallback)}
        className={`h-8 text-right tabular-nums ${set ? 'border-primary/45' : ''}`}
      />
    </Field>
  )
}
