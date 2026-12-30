import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus, Trash2, RefreshCw, ArrowDown, ArrowUp } from "lucide-react"
import { useState, type FormEvent } from "react"
import type {
  ProviderConfig,
  ProviderDraft,
} from "../../../api/src/routes/ai-providers/model"
import type {
  VectorConfig,
  VectorDraft,
} from "../../../api/src/routes/vectors/model"
import { ApiError, api, dateTime } from "@/lib/api"
import {
  Badge,
  ConfirmAction,
  Field,
  PageHeading,
  QueryState,
} from "./admin-ui"
import { Button } from "./ui/button"

type Row = VectorConfig["providers"][number]
type Config = VectorConfig | ProviderConfig

function isAiConfig(config: Config): config is ProviderConfig {
  return "model" in config
}

export function ProviderSettingsPage({ ai }: { ai: boolean }) {
  const endpoint = ai ? "/ai-providers" : "/vector-providers"
  const queryKey = [endpoint]
  const client = useQueryClient()
  const [edited, setEdited] = useState<Row[]>()
  const [base, setBase] = useState<Config>()
  const [needsReview, setNeedsReview] = useState(false)
  const [latest, setLatest] = useState<Config>()
  const [reset, setReset] = useState(0)
  const [draft, setDraft] = useState<VectorDraft | ProviderDraft>()
  const [model, setModel] = useState<string>()
  const [notice, setNotice] = useState("")
  const [testing, setTesting] = useState("")
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api<VectorConfig | ProviderConfig>(endpoint, { signal }),
    enabled: !edited && !testing,
    staleTime: 0,
    refetchInterval: 30000,
  })
  const data = base ?? query.data
  if (!data)
    return (
      <QueryState
        pending={query.isPending}
        error={query.error}
        retry={query.refetch}
      />
    )
  const rows: Row[] = edited ?? data.providers
  const settings = isAiConfig(data) ? data : undefined
  const selectedModel = model ?? settings?.model ?? ""
  const revision = data.revision
  function edit(next: Row[]) {
    setBase(data)
    setEdited(next)
    setNotice("")
  }
  async function readLatest() {
    setLatest(undefined)
    const result = await query.refetch()
    if (result.isSuccess) setLatest(result.data)
  }
  function move(i: number, step: number) {
    const next = [...rows]
    const [row] = next.splice(i, 1)
    next.splice(i + step, 0, row)
    edit(next)
  }
  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (needsReview && !latest) return
    const saveRevision = latest?.revision ?? revision
    const form = new FormData(event.currentTarget)
    const providers = rows.map((row, i) => {
      const field = (key: string) =>
        String(form.get(`${row.id}-${key}`) ?? "").trim()
      return {
        id: row.id,
        name: field("name"),
        baseUrl: field("url"),
        model: field("model") || selectedModel.trim(),
        timeoutMs: Number(field("timeout")),
        apiKey: field("key") || undefined,
        enabled: field("enabled") === "on",
        priority: i + 1,
      }
    })
    let urls: string[]
    try {
      urls = providers.map((p) => new URL(p.baseUrl).href.replace(/\/+$/, ""))
    } catch {
      setNotice("请填写有效的 HTTPS 接口地址。")
      return
    }
    if (new Set(urls).size !== providers.length) {
      setNotice("各站点的接口地址不能重复。")
      return
    }
    if (ai) {
      const enabled = form.has("active")
      if (enabled && !providers.some((p) => p.enabled))
        return setNotice("开启服务前请至少启用一个站点。")
      if (
        providers.some(
          (p) =>
            p.model.split("/").at(-1)?.toLowerCase() !==
            selectedModel.trim().toLowerCase()
        )
      )
        return setNotice("站点模型必须与统一模型一致，可添加命名空间前缀。")
      setDraft({
        revision: saveRevision,
        enabled,
        model: selectedModel.trim(),
        providers,
        maxInput: Number(form.get("maxInput")),
        maxOutput: Number(form.get("maxOutput")),
        concurrency: Number(form.get("concurrency")),
      })
    } else setDraft({ revision: saveRevision, providers })
  }
  async function check(row: Row) {
    setTesting(row.id)
    setNotice("")
    try {
      const result = await api<{
        latencyMs: number
        dimensions?: number
        firstTextMs?: number
      }>(`${endpoint}/${row.id}/test`, {
        method: "POST",
        timeoutMs: ai ? 50000 : 35000,
      })
      setNotice(
        ai
          ? `${row.name} 测试通过，首字 ${result.firstTextMs} ms · 总耗时 ${result.latencyMs} ms`
          : `${row.name} 测试通过，${result.latencyMs} ms · ${result.dimensions} 维`
      )
      await query.refetch()
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "测试失败。")
    } finally {
      setTesting("")
    }
  }
  return (
    <>
      <PageHeading
        title={ai ? "AI 生成服务" : "向量服务"}
        description={
          ai
            ? "Pro+ 会员可使用固定流式任务，与向量服务共用钱包。"
            : "Qwen3-Embedding-8B · 1024 维。建立索引和搜索按输入字数扣点。"
        }
        action={
          <Badge tone={settings?.enabled ? "positive" : "neutral"}>
            {settings ? `${settings.enabled ? "已开启" : "已关闭"} · ` : ""}修订{" "}
            {revision}
          </Badge>
        }
      />
      {needsReview && (
        <section
          className="data-panel mb-4 space-y-2 p-4"
          aria-label="核对服务器配置"
        >
          <h2>核对服务器配置</h2>
          <p>
            保存发生冲突或结果尚未确认。请核对当前版本后再决定是否整体替换，或撤销草稿采用服务器配置。
          </p>
          <Button
            type="button"
            variant="outline"
            disabled={query.isFetching}
            onClick={() => void readLatest()}
          >
            读取最新配置
          </Button>
          {latest && (
            <div className="space-y-1 text-sm break-all">
              <p>
                服务器修订 {latest.revision} · {latest.providers.length} 个站点
              </p>
              {"model" in latest && (
                <p>
                  {latest.enabled ? "开启" : "关闭"} · 模型{" "}
                  {latest.model ?? "未设置"} · 输入 {latest.maxInput} 字 · 输出{" "}
                  {latest.maxOutput} 字 · 并发 {latest.concurrency}
                </p>
              )}
              {latest.providers.map((p) => (
                <p key={p.id}>
                  {p.priority}. {p.name} · {p.enabled ? "启用" : "停用"} ·{" "}
                  {p.baseUrl} · {p.model} · {p.timeoutMs} ms
                </p>
              ))}
            </div>
          )}
        </section>
      )}
      <form
        autoComplete="off"
        onSubmit={review}
        onChangeCapture={() => {
          if (!edited) edit(rows)
        }}
      >
        <fieldset
          key={`${revision}:${reset}`}
          className="min-w-0"
          disabled={!!draft || !!testing || query.isFetching}
        >
          <section className="data-panel mb-5">
            <div className="panel-heading flex-wrap">
              <h2>{ai ? "模型与用量" : "用量与切换规则"}</h2>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!!edited}
                onClick={() => void query.refetch()}
              >
                <RefreshCw aria-hidden="true" />
                刷新状态
              </Button>
            </div>
            <div className="form-grid items-end p-4 sm:p-5">
              {settings ? (
                <>
                  <Field label="统一模型">
                    <input
                      required
                      maxLength={128}
                      name="model"
                      value={selectedModel}
                      onChange={(event) => setModel(event.target.value)}
                      placeholder="填写不含命名空间的模型名"
                    />
                  </Field>
                  <label className="flex min-h-9 items-center gap-2 text-sm font-medium">
                    <input
                      name="active"
                      type="checkbox"
                      defaultChecked={settings.enabled}
                    />
                    开启官方 AI
                  </label>
                  <Field label="单次输入上限（字）">
                    <input
                      required
                      type="number"
                      min={1}
                      max={200000}
                      name="maxInput"
                      defaultValue={settings.maxInput}
                    />
                  </Field>
                  <Field label="单次输出上限（字）">
                    <input
                      required
                      type="number"
                      min={1}
                      max={32000}
                      name="maxOutput"
                      defaultValue={settings.maxOutput}
                    />
                  </Field>
                  <Field label="每个账号的并发上限">
                    <input
                      required
                      type="number"
                      min={1}
                      max={8}
                      name="concurrency"
                      defaultValue={settings.concurrency}
                    />
                  </Field>
                  <p className="full-width text-xs leading-6 text-muted-foreground">
                    每 500 个非空白 Unicode 码点折合 1
                    点。认证或限流等明确拒绝可切换站点，超时或断流会结束本次生成。
                  </p>
                </>
              ) : (
                <p className="full-width text-xs leading-6 text-muted-foreground">
                  每 500 个非空白 Unicode 码点折合 1
                  点。索引失败释放预留；客户端取消时，按上游已确认的批次结算。
                </p>
              )}
            </div>
          </section>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-semibold">上游站点 · {rows.length} / 10</h2>
            <Button
              type="button"
              variant="outline"
              disabled={rows.length >= 10}
              onClick={() =>
                edit([
                  ...rows,
                  {
                    id: crypto.randomUUID(),
                    name: "",
                    baseUrl: "",
                    timeoutMs: 8000,
                    model: ai ? "" : "Qwen3-Embedding-8B",
                    enabled: true,
                    priority: rows.length + 1,
                    apiKeyConfigured: false,
                    paused: false,
                    cooldownUntil: null,
                  },
                ])
              }
            >
              <Plus />
              添加站点
            </Button>
          </div>
          {!rows.length && (
            <p className="data-panel p-6 text-center text-sm text-muted-foreground">
              尚未配置站点。添加兼容 OpenAI{" "}
              {ai ? "Chat Completions" : "Embeddings"} 的站点后即可启用。
            </p>
          )}
          {rows.map((row, i) => {
            const cooling =
              row.cooldownUntil &&
              Date.parse(row.cooldownUntil) > query.dataUpdatedAt
            const saved = (latest ?? data).providers.find(
              (p) => p.id === row.id
            )
            return (
              <section className="data-panel mb-4" key={row.id}>
                <div className="panel-heading flex-wrap">
                  <div className="flex-wrap">
                    <h2>优先级 {i + 1}</h2>
                    <label className="flex items-center gap-2 text-xs">
                      <input
                        type="checkbox"
                        name={`${row.id}-enabled`}
                        defaultChecked={row.enabled}
                      />
                      启用
                    </label>
                    {row.paused ? (
                      <Badge tone="danger">
                        已暂停 · 检查密钥或余额后测试恢复
                      </Badge>
                    ) : (
                      cooling && (
                        <Badge tone="warning">
                          暂停至 {dateTime(row.cooldownUntil)}
                        </Badge>
                      )
                    )}
                  </div>
                  <div className="flex-wrap">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!!edited || !saved}
                      onClick={() => void check(row)}
                    >
                      {testing === row.id ? "正在测试…" : "测试连接"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`上移站点 ${i + 1}`}
                      disabled={!i}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`下移站点 ${i + 1}`}
                      disabled={i === rows.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`删除站点 ${i + 1}`}
                      onClick={() => edit(rows.filter((r) => r.id !== row.id))}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                <div className="form-grid p-4 sm:p-5">
                  <Field label="站点名称">
                    <input
                      required
                      maxLength={80}
                      name={`${row.id}-name`}
                      defaultValue={row.name}
                    />
                  </Field>
                  <Field
                    label={`接口地址（自动追加 ${ai ? "/chat/completions" : "/embeddings"}）`}
                  >
                    <input
                      required
                      type="url"
                      pattern="https://.*"
                      maxLength={512}
                      placeholder="https://api.example.com/v1"
                      name={`${row.id}-url`}
                      defaultValue={row.baseUrl}
                      onChange={(event) => {
                        const baseUrl = event.currentTarget.value
                        edit(
                          rows.map((r) =>
                            r.id === row.id ? { ...r, baseUrl } : r
                          )
                        )
                      }}
                    />
                  </Field>
                  <Field label="上游模型标识">
                    <input
                      required={!ai}
                      maxLength={ai ? 192 : 128}
                      placeholder={
                        ai ? selectedModel || "留空使用统一模型" : undefined
                      }
                      name={`${row.id}-model`}
                      defaultValue={
                        settings && row.model === settings.model
                          ? ""
                          : row.model
                      }
                    />
                  </Field>
                  <Field label={ai ? "首字时限（毫秒）" : "超时（毫秒）"}>
                    <input
                      required
                      type="number"
                      min={1000}
                      max={30000}
                      name={`${row.id}-timeout`}
                      defaultValue={row.timeoutMs}
                    />
                  </Field>
                  <Field label="API Key">
                    <input
                      type="password"
                      autoComplete="new-password"
                      required={!saved || saved.baseUrl !== row.baseUrl}
                      maxLength={4096}
                      name={`${row.id}-key`}
                      placeholder={
                        saved?.baseUrl === row.baseUrl
                          ? "已设置，留空保留"
                          : "请输入此站点的密钥"
                      }
                    />
                  </Field>
                  <p className="full-width text-xs leading-6 text-muted-foreground">
                    {ai && "模型标识可带供应商前缀，留空使用统一模型。"}
                    地址变更后需要重新填写密钥。保存后可用固定文本测试连接，测试可能产生上游费用。
                  </p>
                </div>
              </section>
            )
          })}
        </fieldset>
        <div className="sticky-action-bar">
          <span role="status" className="sticky-action-status">
            {query.error
              ? "配置读取失败，请刷新。"
              : notice || (edited ? "有未保存的修改" : "已加载当前配置")}
          </span>
          <Button
            type="button"
            variant="outline"
            disabled={!edited || query.isFetching}
            onClick={() => {
              setBase(undefined)
              setLatest(undefined)
              setNeedsReview(false)
              setEdited(undefined)
              setModel(undefined)
              setNotice("")
              setReset(reset + 1)
            }}
          >
            撤销修改
          </Button>
          <Button
            type="submit"
            disabled={
              !edited ||
              (needsReview && !latest) ||
              !!draft ||
              !!testing ||
              query.isFetching ||
              !!query.error
            }
          >
            {latest ? `用草稿替换修订 ${latest.revision}` : "保存配置"}
          </Button>
        </div>
      </form>
      {draft && (
        <ConfirmAction
          action={{
            title: ai ? "保存 AI 生成服务配置" : "保存向量服务配置",
            description: `${"model" in draft ? `模型 ${draft.model}。` : ""}统一按每 500 个非空白 Unicode 码点扣 1 点。${
              draft.providers.some((p) => p.enabled) &&
              (!("enabled" in draft) || draft.enabled)
                ? `用户文本可能依次发送至：${draft.providers
                    .filter((p) => p.enabled)
                    .map((p) => p.baseUrl)
                    .join("、")}。`
                : ai
                  ? "官方 AI 将关闭。"
                  : "没有启用的站点，向量服务将暂停。"
            }未列出的原站点会被删除。`,
            label: "确认保存",
            run: async () => {
              let saved: Config
              try {
                saved = await api<Config>(endpoint, {
                  method: "PUT",
                  body: draft,
                })
              } catch (error) {
                if (
                  error instanceof ApiError &&
                  (error.status === 409 ||
                    error.status === 0 ||
                    error.status >= 500)
                ) {
                  setNeedsReview(true)
                  setDraft(undefined)
                  await readLatest()
                }
                throw error
              }
              client.setQueryData(queryKey, saved)
              void client.invalidateQueries({ queryKey: ["audit"] })
            },
          }}
          onClose={() => setDraft(undefined)}
          onSuccess={() => {
            setBase(undefined)
            setLatest(undefined)
            setNeedsReview(false)
            setEdited(undefined)
            setModel(undefined)
            setNotice(ai ? "AI 生成配置已保存" : "向量配置已保存")
          }}
        />
      )}
    </>
  )
}
