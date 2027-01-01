import CopyButton from './CopyButton.jsx';

// 爆款分析里的店铺上架：选店铺看每个爆款在这些店铺有没有上架，勾选爆款后给所选店铺各生成一个选品码（只含该店铺没上架的）
export const PICK_COUNTRIES = ['美国', '德国', '英国']; // 与 server/routes/shelf.js 一致

const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

// stores：[{ shop, sku_count, updated_at }]（sku_count 为 null = 这个国家还没回传上架数据）
export function StorePicker({ stores, selected, onChange, unlisted, onUnlisted }) {
  if (!stores.length) {
    return <div className="text-xs text-gray-500">还没有店铺：用 AI 工具登记店铺、下载一次商品报告后，这里会列出店铺和上架情况。</div>;
  }
  const toggle = (shop) => onChange(selected.includes(shop) ? selected.filter(s => s !== shop) : [...selected, shop]);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 flex-wrap text-sm">
        <span className="text-gray-500">店铺：</span>
        {stores.map(s => {
          const on = selected.includes(s.shop);
          return (
            <button key={s.shop} type="button" onClick={() => toggle(s.shop)} aria-pressed={on}
              title={s.sku_count == null ? '这个国家还没回传上架数据' : `已上架 ${s.sku_count} 个，${fmtTime(s.updated_at)} 更新`}
              className={`px-2.5 py-1 rounded-lg border text-xs transition-colors ${on ? 'bg-brand-50 border-brand text-brand font-medium' : 'bg-white border-gray-200 text-gray-600 hover:border-gray-300'}`}>
              {on ? '✓ ' : ''}{s.shop}<span className="text-gray-400 font-normal">（{s.sku_count == null ? '暂无数据' : `已上架 ${s.sku_count}`}）</span>
            </button>
          );
        })}
        <button type="button" className="text-xs text-brand hover:underline" onClick={() => onChange(selected.length === stores.length ? [] : stores.map(s => s.shop))}>
          {selected.length === stores.length ? '取消全选' : '全选店铺'}
        </button>
      </div>
      {stores.some(s => selected.includes(s.shop) && s.sku_count == null) && (
        <div className="text-xs text-amber-600">
          {stores.filter(s => selected.includes(s.shop) && s.sku_count == null).map(s => s.shop).join('、')} 在本国家还没回传上架数据，全部按未上架显示（AI 工具跑一次该店铺该国家的任务后自动更新）
        </div>
      )}
      {selected.length > 0 && (
        <label className="inline-flex items-center gap-1 text-sm text-gray-600 cursor-pointer">
          <input type="checkbox" checked={unlisted} onChange={e => onUnlisted(e.target.checked)} />
          只看未上架（所选店铺里有一个没上架就显示）
        </label>
      )}
    </div>
  );
}

// 每行的上架情况：所选店铺各一个标记
export function ListedChips({ listed, shops }) {
  if (!listed || !shops.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {shops.map(s => (
        <span key={s} className={`text-[11px] rounded px-1.5 py-0.5 ${listed[s] ? 'bg-green-50 text-green-700' : 'bg-gray-100 text-gray-500'}`}
          title={listed[s] ? `${s} 已上架` : `${s} 未上架`}>
          {listed[s] ? '✓' : '✗'} {s}
        </span>
      ))}
    </div>
  );
}

// 已选几个爆款 + 选中全部 + 带上同组父子体（withFamily 为 null = 这个来源没有父子数据，不显示）+ 生成选品码
export function PickBar({ country, count, allMode, total, shopsCount, picking, onSelectAll, onClear, onGenerate, withFamily = null, onWithFamily }) {
  if (!PICK_COUNTRIES.includes(country)) {
    return <div className="text-xs text-gray-500">选品码只支持 {PICK_COUNTRIES.join(' / ')}</div>;
  }
  return (
    <div className="bg-white rounded-xl shadow px-3 py-2 flex items-center gap-3 flex-wrap text-sm">
      <span className="text-gray-600">{allMode ? `已选符合条件的全部 ${total} 个爆款` : `已选 ${count} 个爆款`}</span>
      {!allMode && total > 0 && (
        <button type="button" className="btn btn-ghost border text-xs py-1 px-2" onClick={onSelectAll} title="按上面的天数、至少减少几件、是否排除库存为 0 选中全部（不只是这一页）">
          ☑️ 选中符合条件的全部 {total} 个
        </button>
      )}
      {(allMode || count > 0) && <button type="button" className="text-xs text-gray-500 hover:underline" onClick={onClear}>清空</button>}
      {withFamily != null && (
        <label className="inline-flex items-center gap-1 text-xs text-gray-600 cursor-pointer ml-auto" title="选中的爆款有父子变体（同一 F-SKU）时，同组的其他子体也一起放进选品码（店铺已上架的照样跳过）">
          <input type="checkbox" checked={withFamily} onChange={e => onWithFamily(e.target.checked)} /> 带上同组父子体
        </label>
      )}
      <button type="button" onClick={onGenerate} disabled={picking || !(allMode || count) || !shopsCount}
        title={!shopsCount ? '先在上面选店铺' : ''}
        className={`btn btn-primary text-xs py-1 px-2 disabled:opacity-50 ${withFamily == null ? 'ml-auto' : ''}`}>
        🎯 {picking ? '生成中…' : `为所选 ${shopsCount} 个店铺生成选品码`}
      </button>
    </div>
  );
}

// 生成结果：每个店铺一个选品码（该店铺都已上架的跳过）；familyAdded = 带上的同组父子体个数
export function PickResults({ results, familyAdded = 0, onClose }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-xl shadow-xl p-5 w-full max-w-md space-y-3" onClick={e => e.stopPropagation()} role="dialog" aria-label="选品码">
        <div className="font-bold">🎯 选品码已生成</div>
        {familyAdded > 0 && <div className="text-xs text-gray-500">已带上选中爆款的同组父子体 {familyAdded} 个（各店铺已上架的照样跳过）</div>}
        <div className="space-y-2">
          {results.map(r => (
            <div key={r.store} className="border rounded-lg p-2.5">
              <div className="text-xs text-gray-500">{r.store}</div>
              {r.pick_code ? (
                <div className="flex items-center gap-2">
                  <span className="text-xl font-mono tracking-widest text-gray-900 select-all">{r.pick_code}</span>
                  <CopyButton text={r.pick_code} title="复制选品码" />
                  <span className="ml-auto text-xs text-gray-500">{r.sku_count} 个 SKU</span>
                </div>
              ) : <div className="text-sm text-gray-400">{r.skipped}</div>}
            </div>
          ))}
        </div>
        <div className="text-xs text-gray-500">在 AI 工具「AI 指令 → ERP选品上架」里选对应店铺、填它的选品码；最后一次使用后 7 天内有效。</div>
        <div className="flex justify-end"><button className="btn btn-ghost border" onClick={onClose}>关闭</button></div>
      </div>
    </div>
  );
}
