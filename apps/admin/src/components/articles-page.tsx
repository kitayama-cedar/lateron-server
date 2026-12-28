import { useQuery } from "@tanstack/react-query"
import { Bookmark, RefreshCw, Search } from "lucide-react"
import { useState, type FormEvent } from "react"
import { api, formFilters } from "@/lib/api"
import {
  Badge,
  Field,
  Modal,
  PageHeading,
  Pagination,
  QueryState,
} from "./admin-ui"
import { Button } from "./ui/button"

type View = "articles" | "records"
type Article = {
  id: string
  title: string | null
  url: string | null
  author: string | null
  summary: string | null
  kind: string
  scope: "public" | "private"
  status: "ok" | "missing"
  firstSaved: number
  lastSaved: number
  updatedAt: number
  collectors: number
  saves: number
  bytes: number | null
  read: number | null
  starred: number | null
  archived: number | null
  highlights: number | null
  notes: number | null
  ownerId: string | null
}
type Results = {
  stats: {
    saves: number
    today: number
    collectors: number
    missing: number
    objects: number | null
    storedBytes: number | null
  }
  total: number
  items: Article[]
}

const time = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString("zh-CN", { hour12: false })
const count = (value: number | null) => value?.toLocaleString("zh-CN") ?? "—"
function size(bytes: number | null) {
  if (bytes === null) return "—"
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  let index = 0
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024
    index++
  }
  return `${bytes.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} ${units[index]}`
}
const scopeName = { public: "公开", private: "私有" }
const statusName = { ok: "正常", missing: "缺失" }

function Overview({
  stats,
  isSuper,
}: {
  stats?: Results["stats"]
  isSuper: boolean
}) {
  const entries = [
    ["收藏总数", stats && count(stats.saves)],
    ["今日新增", stats && count(stats.today)],
    ["收藏人数", stats && count(stats.collectors)],
    ["正文缺失", stats && count(stats.missing)],
  ]
  if (isSuper)
    entries.push(
      ["存储对象", stats && count(stats.objects)],
      ["存储用量", stats && size(stats.storedBytes)]
    )
  return (
    <dl
      aria-label="文章统计"
      className={`data-panel mb-5 grid grid-cols-2 gap-4 p-4 sm:p-5 ${isSuper ? "sm:grid-cols-3 xl:grid-cols-6" : "sm:grid-cols-4"}`}
    >
      {entries.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="mt-1 text-xl font-semibold wrap-anywhere tabular-nums">
            {value ?? "—"}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function ArticleDetails({
  item,
  records,
  isSuper,
  onRecords,
  onClose,
}: {
  item: Article
  records: boolean
  isSuper: boolean
  onRecords: () => void
  onClose: () => void
}) {
  const fields = [
    ["文章 ID", item.id],
    ["类型", item.kind],
    ["存储范围", scopeName[item.scope]],
    ["正文状态", statusName[item.status]],
    ["首次收藏", time(item.firstSaved)],
    ["最近收藏", time(item.lastSaved)],
    ["更新时间", time(item.updatedAt)],
  ]
  if (isSuper) fields.push(["正文大小", size(item.bytes)])
  if (records && isSuper) fields.push(["收藏用户 ID", item.ownerId ?? "—"])
  if (!records)
    fields.push(
      ["收藏人数", count(item.collectors)],
      ["收藏次数", count(item.saves)]
    )
  const engagement = [
    ["已读", item.read],
    ["星标", item.starred],
    ["归档", item.archived],
    ["划线", item.highlights],
    ["笔记", item.notes],
  ] as const
  return (
    <Modal
      wide
      title={records ? "收藏记录详情" : "文章详情"}
      description={item.title || "标题已脱敏"}
      onClose={onClose}
    >
      <dl className="detail-grid">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
        <div>
          <dt>作者</dt>
          <dd>{item.author ?? "未提供"}</dd>
        </div>
        <div className="full-width">
          <dt>网址</dt>
          <dd>{item.url ?? "未提供"}</dd>
        </div>
        <div className="full-width">
          <dt>摘要</dt>
          <dd>{item.summary ?? "未提供"}</dd>
        </div>
      </dl>
      {!records && engagement.some(([, value]) => value !== null) && (
        <section className="detail-section">
          <h3>
            阅读互动 <span>聚合统计</span>
          </h3>
          <dl className="grid grid-cols-3 gap-3 sm:grid-cols-5">
            {engagement.map(
              ([label, value]) =>
                value !== null && (
                  <div key={label} className="stat-item">
                    <dt className="stat-item-label">{label}</dt>
                    <dd className="stat-item-value">{count(value)}</dd>
                  </div>
                )
            )}
          </dl>
        </section>
      )}
      {isSuper && !records && (
        <div className="modal-footer">
          <Button variant="outline" onClick={onRecords}>
            <Bookmark />
            查看收藏记录
          </Button>
        </div>
      )}
    </Modal>
  )
}

function ArticleRow({
  item,
  records,
  isSuper,
  onRecords,
}: {
  item: Article
  records: boolean
  isSuper: boolean
  onRecords: () => void
}) {
  const [open, setOpen] = useState(false)
  const tally = records
    ? (item.ownerId ?? "—")
    : `${count(item.collectors)} 人 · ${count(item.saves)} 次`
  return (
    <tr>
      <td>
        <div className="user-cell">
          <div>
            <strong>{item.title || "标题已脱敏"}</strong>
            <span>{item.id}</span>
          </div>
        </div>
        <div className="mt-1 max-w-44 truncate text-xs text-muted-foreground md:hidden">
          {tally}
        </div>
      </td>
      <td className="hidden md:table-cell">
        <div className="max-w-36 truncate">{item.kind}</div>
        <div className="text-xs text-muted-foreground">
          {scopeName[item.scope]}
        </div>
      </td>
      <td className="hidden md:table-cell">
        <div className="max-w-44 truncate">{tally}</div>
      </td>
      {isSuper && (
        <td className="col-num hidden lg:table-cell">{size(item.bytes)}</td>
      )}
      <td className="hidden lg:table-cell">{time(item.lastSaved)}</td>
      <td>
        <Badge tone={item.status === "ok" ? "positive" : "warning"}>
          {statusName[item.status]}
        </Badge>
      </td>
      <td className="col-actions">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          详情
        </Button>
        {open && (
          <ArticleDetails
            item={item}
            records={records}
            isSuper={isSuper}
            onRecords={onRecords}
            onClose={() => setOpen(false)}
          />
        )}
      </td>
    </tr>
  )
}

function Filters({
  isSuper,
  onSubmit,
  onReset,
}: {
  isSuper: boolean
  onSubmit: (filters: Record<string, string | number | undefined>) => void
  onReset: () => void
}) {
  const [invalid, setInvalid] = useState(false)
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const { from, to, q, kind, scope, status, account, sort, direction } =
      formFilters(event.currentTarget)
    const start = from ? Date.parse(from) / 1000 : undefined
    const end = to ? Date.parse(to) / 1000 : undefined
    if (start !== undefined && end !== undefined && start > end) {
      setInvalid(true)
      return
    }
    setInvalid(false)
    onSubmit({
      q,
      kind,
      scope,
      status,
      from: start,
      to: end,
      direction,
      account: isSuper ? account : undefined,
      sort: !isSuper && sort === "bytes" ? undefined : sort,
    })
  }
  return (
    <form
      className="filter-form"
      autoComplete="off"
      onSubmit={submit}
      onReset={() => {
        setInvalid(false)
        onReset()
      }}
    >
      <div className="filter-row">
        <Field label="搜索文章" className="field-wide">
          <div className="search-field">
            <Search size={16} />
            <input name="q" placeholder="文章 ID（私人标题不可搜索）" />
          </div>
        </Field>
        {isSuper && (
          <Field label="收藏用户">
            <input name="account" placeholder="完整邮箱或用户 ID" />
          </Field>
        )}
        <div className="grid w-full grid-cols-2 gap-3 sm:w-auto">
          <Field label="排序依据">
            <select name="sort">
              <option value="latest">最近收藏</option>
              <option value="collectors">收藏人数</option>
              {isSuper && <option value="bytes">正文大小</option>}
            </select>
          </Field>
          <Field label="排序方向">
            <select name="direction">
              <option value="desc">降序</option>
              <option value="asc">升序</option>
            </select>
          </Field>
        </div>
        <div className="filter-actions flex gap-2">
          <Button type="submit">查询</Button>
          <Button type="reset" variant="outline">
            重置
          </Button>
        </div>
      </div>
      <details className="advanced-filters">
        <summary>更多筛选</summary>
        <div className="filter-row">
          <Field label="类型">
            <input name="kind" placeholder="全部类型" />
          </Field>
          <Field label="存储范围">
            <select name="scope">
              <option value="">全部</option>
              <option value="public">公开</option>
              <option value="private">私有</option>
            </select>
          </Field>
          <Field label="正文状态">
            <select name="status">
              <option value="">全部</option>
              <option value="ok">正常</option>
              <option value="missing">缺失</option>
            </select>
          </Field>
          <Field label="收藏时间起（含）">
            <input name="from" type="datetime-local" step="1" />
          </Field>
          <Field label="收藏时间止（含）">
            <input name="to" type="datetime-local" step="1" />
          </Field>
        </div>
      </details>
      {invalid && (
        <p role="alert" className="error-message">
          起始时间不能晚于结束时间。
        </p>
      )}
    </form>
  )
}

export function ArticlesPage({ isSuper }: { isSuper: boolean }) {
  const [view, setView] = useState<View>("articles")
  const [articleId, setArticleId] = useState<string>()
  const [filters, setFilters] = useState<
    Record<string, string | number | undefined>
  >({})
  const [page, setPage] = useState(1)
  const records = view === "records"
  const body = { ...filters, view, page, articleId }
  const query = useQuery({
    queryKey: ["articles", body],
    queryFn: ({ signal }) =>
      api<Results>("/articles/query", { method: "POST", body, signal }),
    gcTime: 0,
  })
  const data = query.error ? undefined : query.data
  function changeView(next: View, id?: string) {
    setView(next)
    setArticleId(id)
    setFilters({})
    setPage(1)
  }
  return (
    <>
      <PageHeading
        title="文章管理"
        description="所有客户端共用内容库，统计不随筛选变化；今日按上海时区。私人正文和笔记不可查看，私人元数据已脱敏。"
        action={
          <Button
            variant="outline"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw />
            刷新列表
          </Button>
        }
      />
      <Overview stats={data?.stats} isSuper={isSuper} />
      <section className="data-panel">
        <div className="panel-heading">
          {isSuper ? (
            <div role="group" aria-label="文章视图">
              <Button
                size="sm"
                variant={records ? "ghost" : "secondary"}
                aria-pressed={!records}
                onClick={() => records && changeView("articles")}
              >
                聚合文章
              </Button>
              <Button
                size="sm"
                variant={records ? "secondary" : "ghost"}
                aria-pressed={records}
                onClick={() => !records && changeView("records")}
              >
                收藏记录
              </Button>
            </div>
          ) : (
            <h2>聚合文章</h2>
          )}
          <span>{records ? "按用户收藏列出" : "按文章合并"} · 每页 20 条</span>
        </div>
        {articleId && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2 text-sm wrap-anywhere">
            文章 ID：{articleId}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => changeView("records")}
            >
              全部收藏记录
            </Button>
          </div>
        )}
        <Filters
          key={`${view}:${articleId ?? ""}`}
          isSuper={isSuper}
          onSubmit={(values) => {
            setFilters(values)
            setPage(1)
          }}
          onReset={() => changeView(view)}
        />
        <QueryState
          pending={query.isPending}
          error={query.error}
          retry={query.refetch}
          empty={data?.items.length === 0}
        />
        {data && data.items.length > 0 && (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>文章</th>
                  <th className="hidden md:table-cell">类型 / 存储</th>
                  <th className="hidden md:table-cell">
                    {records ? "收藏用户 ID" : "收藏人数 / 次数"}
                  </th>
                  {isSuper && (
                    <th className="col-num hidden lg:table-cell">正文大小</th>
                  )}
                  <th className="hidden lg:table-cell">最近收藏</th>
                  <th>正文</th>
                  <th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <ArticleRow
                    key={JSON.stringify([item.id, item.ownerId])}
                    item={item}
                    records={records}
                    isSuper={isSuper}
                    onRecords={() => changeView("records", item.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && (
          <Pagination
            total={data.total}
            offset={(page - 1) * 20}
            onChange={(offset) => setPage(offset / 20 + 1)}
            busy={query.isFetching}
          />
        )}
      </section>
    </>
  )
}
