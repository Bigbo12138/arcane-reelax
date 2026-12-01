import { useState, useEffect } from 'react';
import { api, apiGet, apiPost } from '../lib/api';
import { fmt } from '../lib/ui';
import { AdminContentTab, AdminAnnouncementsTab, AdminSettingsTab, AdminMarketTab, AdminSocialTab, AdminAuditTab, AdminBotsTab } from './AdminExtended';

const WEATHER_LABELS: Record<string, string> = {
  clear: '晴朗 (clear)',
  rain: '雨幕 (rain)',
  gale: '强风 (gale)',
  mist: '浓雾 (mist)',
  heatwave: '热浪 (heatwave)',
  tempest: '雷暴 (tempest)',
  wither_tide: '枯潮 (wither_tide)',
  gilded_current: '金风 (gilded_current)',
  arcane_surge: '奥秘涌流 (arcane_surge)',
};

const BUFF_LABELS: Record<string, string> = {
  experience: '经验加成',
  gold: '金币加成',
  strength: '力量加成',
  intelligence: '智力加成',
  luck: '运气加成',
  endurance: '耐力加成',
};

const CHEST_OPTIONS = [
  { id: '', label: '不发放宝箱' },
  { id: 'rusted_gear_chest', label: '锈蚀宝箱' },
  { id: 'mysterious_gear_chest', label: '神话宝箱' },
  { id: 'arcane_gear_chest', label: '奥术宝箱' },
];

const ITEM_OPTIONS = [
  { id: '', label: '不发放材料' },
  { id: 'furnace_carbon', label: '炉岩碳' },
  { id: 'legendary_gear_crystal', label: '传说结晶' },
  { id: 'mythic_gear_crystal', label: '神话结晶' },
  { id: 'exotic_gear_crystal', label: '奇异结晶' },
  { id: 'relic_fragment_gift_box', label: '遗物碎片礼盒' },
];

export default function AdminPage() {
  const [loggedIn, setLoggedIn] = useState<boolean | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [tab, setTab] = useState<'overview' | 'players' | 'bots' | 'cdk' | 'events' | 'content' | 'announcements' | 'settings' | 'market' | 'social' | 'logs' | 'audit'>('overview');
  const [overview, setOverview] = useState<any>(null);
  const [players, setPlayers] = useState<any[]>([]);
  const [playerQuery, setPlayerQuery] = useState('');
  const [cdks, setCdks] = useState<any[]>([]);
  const [logs, setLogs] = useState<any>(null);
  const [notice, setNotice] = useState('');

  const [allGold, setAllGold] = useState('');
  const [allRelics, setAllRelics] = useState('');
  const [allFragments, setAllFragments] = useState('');
  const [allReason, setAllReason] = useState('维护补偿');

  const toast = (msg: string) => { setNotice(msg); setTimeout(() => setNotice(''), 4000); };

  useEffect(() => {
    apiGet<any>('/api/admin/me').then(() => setLoggedIn(true)).catch(() => setLoggedIn(false));
  }, []);

  useEffect(() => {
    if (!loggedIn) return;
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loggedIn, tab]);

  const refresh = async () => {
    if (tab === 'overview') setOverview(await apiGet('/api/admin/overview').catch(() => null));
    if (tab === 'players') {
      const r = await apiGet<any>(`/api/admin/players?q=${encodeURIComponent(playerQuery)}`).catch(() => null);
      setPlayers(r?.players ?? []);
    }
    if (tab === 'cdk') setCdks((await apiGet<any>('/api/admin/cdks').catch(() => null))?.items ?? []);
    if (tab === 'logs') setLogs(await apiGet('/api/admin/logs').catch(() => null));
  };

  if (loggedIn === null) return <div className="page-loading"><span className="spin">◌</span>正在验证管理员身份</div>;

  if (!loggedIn) {
    return (
      <div className="standard-page admin-page" style={{ maxWidth: 420 }}>
        <header className="page-heading"><div><h1>管理后台</h1><p>Arcane Reelax Admin</p></div></header>
        <section className="auth-form" style={{ border: '1px solid var(--border)', padding: 24, borderRadius: 4 }}>
          <label style={{ display: 'block', marginTop: 10 }}>管理员账号
            <input style={{ width: '100%', marginTop: 6, border: '1px solid var(--border)', borderRadius: 3, padding: '10px 12px' }} value={username} onChange={(e) => setUsername(e.target.value)} />
          </label>
          <label style={{ display: 'block', marginTop: 10 }}>密码
            <input type="password" style={{ width: '100%', marginTop: 6, border: '1px solid var(--border)', borderRadius: 3, padding: '10px 12px' }} value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          {error && <p className="operation-error">{error}</p>}
          <button className="primary-button" style={{ width: '100%', marginTop: 16 }} type="button" onClick={async () => {
            try {
              await apiPost('/api/admin/login', { username, password });
              setLoggedIn(true);
            } catch (e: any) { setError(e.message); }
          }}>登录管理后台</button>
        </section>
      </div>
    );
  }

  return (
    <div className="standard-page admin-page" style={{ maxWidth: 1280 }}>
      <header className="page-heading">
        <div><h1>管理后台</h1><p>玩家管理 · 资源与道具发放 · CDK · 事件与增益 · 白名单与审计</p></div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="secondary-button" type="button" onClick={refresh}>刷新</button>
          <button className="secondary-button" type="button" onClick={async () => { await apiPost('/api/admin/logout', {}); setLoggedIn(false); }}>退出管理</button>
        </div>
      </header>
      {notice && <div className="operation-error" style={{ color: 'var(--reed)' }}>{notice}</div>}

      <div className="segmented-control admin-tabs">
        <button type="button" aria-pressed={tab === 'overview'} onClick={() => setTab('overview')}>总览</button>
        <button type="button" aria-pressed={tab === 'players'} onClick={() => setTab('players')}>玩家</button>
        <button type="button" aria-pressed={tab === 'bots'} onClick={() => setTab('bots')}>人机管理</button>
        <button type="button" aria-pressed={tab === 'cdk'} onClick={() => setTab('cdk')}>CDK 礼包码</button>
        <button type="button" aria-pressed={tab === 'events'} onClick={() => setTab('events')}>事件控制</button>
        <button type="button" aria-pressed={tab === 'content'} onClick={() => setTab('content')}>内容管理</button>
        <button type="button" aria-pressed={tab === 'announcements'} onClick={() => setTab('announcements')}>公告</button>
        <button type="button" aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>参数</button>
        <button type="button" aria-pressed={tab === 'market'} onClick={() => setTab('market')}>市场</button>
        <button type="button" aria-pressed={tab === 'social'} onClick={() => setTab('social')}>社交</button>
        <button type="button" aria-pressed={tab === 'logs'} onClick={() => setTab('logs')}>日志</button>
        <button type="button" aria-pressed={tab === 'audit'} onClick={() => setTab('audit')}>审计</button>
      </div>

      {tab === 'overview' && overview && (
        <div className="admin-grid">
          <div className="admin-stat"><span>玩家</span><b className="mono">{fmt(overview.counts.players)}</b></div>
          <div className="admin-stat"><span>账号</span><b className="mono">{fmt(overview.counts.accounts)}</b></div>
          <div className="admin-stat"><span>在线钓鱼批次</span><b className="mono">{fmt(overview.counts.activeRuns)}</b></div>
          <div className="admin-stat"><span>市场在售订单</span><b className="mono">{fmt(overview.counts.activeOrders)}</b></div>
          <div className="admin-stat"><span>公会</span><b className="mono">{fmt(overview.counts.guilds)}</b></div>
          <div className="admin-stat"><span>组队船</span><b className="mono">{fmt(overview.counts.partyBoats)}</b></div>
          <div className="admin-stat"><span>今日签到</span><b className="mono">{fmt(overview.counts.todayCheckIns)}</b></div>
          <div className="admin-stat"><span>全服金币</span><b className="gold-text mono">{fmt(overview.economy.gold)}</b></div>
          <div className="admin-stat"><span>全服遗物</span><b className="mono">{fmt(overview.economy.relics)}</b></div>
          <div className="admin-stat"><span>全服碎片</span><b className="mono">{fmt(overview.economy.fragments)}</b></div>
        </div>
      )}

      {tab === 'players' && (
        <>
          <section className="admin-panel" style={{ marginBottom: 14 }}>
            <h3>全服补偿发放</h3>
            <div className="admin-toolbar">
              <input placeholder="全服金币" value={allGold} onChange={(e) => setAllGold(e.target.value)} />
              <input placeholder="全服遗物" value={allRelics} onChange={(e) => setAllRelics(e.target.value)} />
              <input placeholder="全服碎片" value={allFragments} onChange={(e) => setAllFragments(e.target.value)} />
              <input placeholder="补偿原因" value={allReason} onChange={(e) => setAllReason(e.target.value)} />
              <button className="primary-button" type="button" onClick={async () => {
                if (!confirm(`确认向全服所有玩家发放：金币 ${allGold || 0}、遗物 ${allRelics || 0}、碎片 ${allFragments || 0}？`)) return;
                try {
                  const r = await apiPost<any>('/api/admin/players/grant-all', {
                    gold: Number(allGold || 0), relics: Number(allRelics || 0), fragments: Number(allFragments || 0), reason: allReason,
                  });
                  toast(`全服发放成功，覆盖 ${r.affected} 名玩家`);
                  setAllGold(''); setAllRelics(''); setAllFragments('');
                  refresh();
                } catch (e: any) { toast(`发放失败：${e.message}`); }
              }}>全服发放</button>
            </div>
          </section>

          <div className="admin-toolbar">
            <input placeholder="搜索玩家昵称 / ID / QQ邮箱" value={playerQuery} onChange={(e) => setPlayerQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') refresh(); }} />
            <button className="secondary-button" type="button" onClick={refresh}>搜索</button>
          </div>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead><tr><th>ID</th><th>昵称 / 邮箱</th><th>等级</th><th>资产（金/遗/碎）</th><th>状态</th><th>管理操作</th></tr></thead>
              <tbody>
                {players.map((p) => (
                  <AdminPlayerRow key={p.id} p={p} toast={toast} onChanged={refresh} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {tab === 'bots' && <AdminBotsTab toast={toast} />}
      {tab === 'cdk' && <AdminCdkTab cdks={cdks} toast={toast} onChanged={refresh} />}
      {tab === 'events' && <AdminEventsTab toast={toast} onChanged={refresh} />}
      {tab === 'content' && <AdminContentTab toast={toast} />}

      {tab === 'announcements' && <AdminAnnouncementsTab toast={toast} />}
      {tab === 'settings' && <AdminSettingsTab toast={toast} />}
      {tab === 'market' && <AdminMarketTab toast={toast} />}
      {tab === 'social' && <AdminSocialTab />}

      {tab === 'audit' && <AdminAuditTab />}

      {tab === 'logs' && logs && (
        <div className="admin-panels">
          <section className="admin-panel">
            <h3>CDK 兑换记录（{logs.redemptions?.length ?? 0}）</h3>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead><tr><th>兑换码</th><th>玩家</th><th>时间</th></tr></thead>
                <tbody>
                  {logs.redemptions?.map((r: any) => (
                    <tr key={r.code + r.redeemedAt}>
                      <td className="mono">{r.code}</td>
                      <td>{r.nickname} <span className="muted mono">#{r.publicId}</span></td>
                      <td className="mono">{r.redeemedAt?.slice(0, 19).replace('T', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="admin-panel">
            <h3>最近市场成交记录（{logs.trades?.length ?? 0}）</h3>
            <div className="admin-table-wrap">
              <table className="admin-table">
                <thead><tr><th>类型</th><th>数量</th><th>单价</th><th>卖家 → 买家</th><th>时间</th></tr></thead>
                <tbody>
                  {logs.trades?.map((t: any) => (
                    <tr key={t.id}>
                      <td>{t.assetType}</td>
                      <td className="mono">{fmt(t.quantity)}</td>
                      <td className="gold-text mono">{fmt(t.unitPrice)}</td>
                      <td>{t.sellerNickname} → {t.buyerNickname}</td>
                      <td className="mono">{t.createdAt?.slice(0, 19).replace('T', ' ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function AdminPlayerRow({ p, toast, onChanged }: { p: any; toast: (s: string) => void; onChanged: () => void }) {
  const [gold, setGold] = useState('');
  const [relics, setRelics] = useState('');
  const [fragments, setFragments] = useState('');
  const [level, setLevel] = useState('');
  const [chestId, setChestId] = useState('');
  const [chestQty, setChestQty] = useState('1');
  const [itemId, setItemId] = useState('');
  const [itemQty, setItemQty] = useState('10');

  const isBanned = p.marketAccessStatus === 'banned';
  const marketDisabled = p.marketAccessStatus === 'disabled';

  return (
    <tr>
      <td className="mono">{p.publicId}</td>
      <td>
        <div><b>{p.nickname}</b></div>
        <div className="muted mono" style={{ fontSize: 12 }}>{p.email || '—'}</div>
      </td>
      <td className="mono">Lv.{fmt(p.level)}{p.reincarnationRound > 0 ? ` (${p.reincarnationRound}转)` : ''}</td>
      <td className="mono" style={{ fontSize: 12 }}>
        <div className="gold-text">金 {fmt(p.gold)}</div>
        <div>遗 {fmt(p.relics)} · 碎 {fmt(p.fragments)}</div>
      </td>
      <td>
        {isBanned ? <span style={{ color: 'var(--crimson)' }}>已封禁</span> : marketDisabled ? <span style={{ color: 'var(--brass)' }}>禁交易</span> : <span style={{ color: 'var(--reed)' }}>正常</span>}
      </td>
      <td>
        <div className="admin-actions" style={{ flexWrap: 'wrap', gap: 6 }}>
          <input style={{ width: 84 }} placeholder="金币" value={gold} onChange={(e) => setGold(e.target.value)} />
          <input style={{ width: 68 }} placeholder="遗物" value={relics} onChange={(e) => setRelics(e.target.value)} />
          <input style={{ width: 68 }} placeholder="碎片" value={fragments} onChange={(e) => setFragments(e.target.value)} />
          <button className="primary-button" type="button" onClick={async () => {
            await apiPost(`/api/admin/players/${p.id}/grant`, {
              gold: Number(gold || 0), relics: Number(relics || 0), fragments: Number(fragments || 0),
            });
            setGold(''); setRelics(''); setFragments('');
            toast(`已发放：${p.nickname}`); onChanged();
          }}>发货币</button>

          <select value={chestId} onChange={(e) => setChestId(e.target.value)}>
            {CHEST_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
          {chestId && <input style={{ width: 52 }} value={chestQty} onChange={(e) => setChestQty(e.target.value)} />}
          <select value={itemId} onChange={(e) => setItemId(e.target.value)}>
            {ITEM_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
          {itemId && <input style={{ width: 52 }} value={itemQty} onChange={(e) => setItemQty(e.target.value)} />}
          {(chestId || itemId) && (
            <button className="primary-button" type="button" onClick={async () => {
              await apiPost(`/api/admin/players/${p.id}/grant-items`, {
                chestId: chestId || null, chestQuantity: chestId ? Number(chestQty || 0) : 0,
                itemId: itemId || null, itemQuantity: itemId ? Number(itemQty || 0) : 0,
              });
              setChestId(''); setItemId('');
              toast(`已发放道具/宝箱：${p.nickname}`); onChanged();
            }}>发道具</button>
          )}

          <input style={{ width: 64 }} placeholder="等级" value={level} onChange={(e) => setLevel(e.target.value)} />
          <button className="secondary-button" type="button" onClick={async () => {
            if (!level) return;
            await apiPost(`/api/admin/players/${p.id}/level`, { level: Number(level) });
            setLevel('');
            toast(`已设置等级：${p.nickname}`); onChanged();
          }}>设级</button>

          <button className="secondary-button" type="button" onClick={async () => {
            const nextName = prompt(`输入 ${p.nickname} 的新角色名（2-24字）：`, p.nickname);
            if (!nextName || nextName.trim() === p.nickname) return;
            try {
              await apiPost(`/api/admin/players/${p.id}/rename`, { nickname: nextName.trim() });
              toast(`已改名：${nextName.trim()}`); onChanged();
            } catch (e: any) { toast(`改名失败：${e.message}`); }
          }}>改名</button>

          <button className="secondary-button" type="button" onClick={async () => {
            await apiPost(`/api/admin/players/${p.id}/clear-fishing`, {});
            toast(`已清理 ${p.nickname} 的钓鱼批次`);
          }}>清钓鱼</button>

          <button className="secondary-button" type="button" onClick={async () => {
            const nextStatus = marketDisabled ? 'enabled' : 'disabled';
            await apiPost(`/api/admin/players/${p.id}/market-access`, { status: nextStatus });
            toast(`${p.nickname} 交易权限已${nextStatus === 'enabled' ? '启用' : '禁用'}`); onChanged();
          }}>{marketDisabled ? '启用交易' : '禁交易'}</button>

          <button className="secondary-button" type="button" onClick={async () => {
            if (!confirm(`重置 ${p.nickname} 的密码并使全部会话失效？`)) return;
            const result = await apiPost<any>(`/api/admin/players/${p.id}/reset-password`, {});
            toast(`临时密码：${result.temporaryPassword}`);
          }}>重置密码</button>

          {isBanned ? (
            <button className="primary-button" type="button" onClick={async () => {
              await apiPost(`/api/admin/players/${p.id}/unban`, {});
              toast(`已解封：${p.nickname}`); onChanged();
            }}>解封</button>
          ) : (
            <button className="danger-button" type="button" onClick={async () => {
              if (!confirm(`确认封禁 ${p.nickname}？`)) return;
              await apiPost(`/api/admin/players/${p.id}/ban`, { reason: '管理员操作' });
              toast(`已封禁：${p.nickname}`); onChanged();
            }}>封禁</button>
          )}
        </div>
      </td>
    </tr>
  );
}

function AdminCdkTab({ cdks, toast, onChanged }: { cdks: any[]; toast: (s: string) => void; onChanged: () => void }) {
  const [gold, setGold] = useState('100000');
  const [relics, setRelics] = useState('0');
  const [fragments, setFragments] = useState('0');
  const [count, setCount] = useState('1');
  const [maxRedemptions, setMaxRedemptions] = useState('1');
  const [expiresDays, setExpiresDays] = useState('');
  const [prefix, setPrefix] = useState('ARC');
  const [customCode, setCustomCode] = useState('');
  const [chestId, setChestId] = useState('');
  const [chestQuantity, setChestQuantity] = useState('1');
  const [itemId, setItemId] = useState('');
  const [itemQuantity, setItemQuantity] = useState('0');
  const [dualRodEarlyAccess, setDualRodEarlyAccess] = useState(false);
  const [generated, setGenerated] = useState('');

  return (
    <>
      <section className="admin-panel">
        <h3>生成礼包码</h3>
        <div className="admin-form-card" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 10 }}>
          <label>生成数量<input value={count} onChange={(e) => setCount(e.target.value)} disabled={!!customCode.trim()} /></label>
          <label>自定义码名（可选）<input placeholder="如 VIP2026" value={customCode} onChange={(e) => setCustomCode(e.target.value)} /></label>
          <label>前缀<input value={prefix} onChange={(e) => setPrefix(e.target.value)} disabled={!!customCode.trim()} /></label>
          <label>单码最大使用次数<input value={maxRedemptions} onChange={(e) => setMaxRedemptions(e.target.value)} /></label>
          <label>有效天数（留空永不过期）<input placeholder="留空永不过期" value={expiresDays} onChange={(e) => setExpiresDays(e.target.value)} /></label>
          <label>金币<input value={gold} onChange={(e) => setGold(e.target.value)} /></label>
          <label>遗物<input value={relics} onChange={(e) => setRelics(e.target.value)} /></label>
          <label>碎片<input value={fragments} onChange={(e) => setFragments(e.target.value)} /></label>
          <label>附赠宝箱
            <select value={chestId} onChange={(e) => setChestId(e.target.value)}>
              {CHEST_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
          <label>宝箱数量<input value={chestQuantity} onChange={(e) => setChestQuantity(e.target.value)} disabled={!chestId} /></label>
          <label>附赠材料
            <select value={itemId} onChange={(e) => setItemId(e.target.value)}>
              {ITEM_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
          <label>材料数量<input value={itemQuantity} onChange={(e) => setItemQuantity(e.target.value)} disabled={!itemId} /></label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, gridColumn: 'span 2' }}>
            <input type="checkbox" checked={dualRodEarlyAccess} onChange={(e) => setDualRodEarlyAccess(e.target.checked)} style={{ width: 'auto' }} />
            <span>发放双属性鱼竿购买资格</span>
          </label>
        </div>
        <div className="admin-toolbar" style={{ marginTop: 12 }}>
          <button className="primary-button" type="button" onClick={async () => {
            try {
              const r = await apiPost<any>('/api/admin/cdks', {
                count: Number(count || 1),
                gold: Number(gold || 0),
                relics: Number(relics || 0),
                fragments: Number(fragments || 0),
                maxRedemptions: Number(maxRedemptions || 1),
                expiresDays: expiresDays.trim() ? Number(expiresDays) : null,
                prefix: prefix.trim() || 'ARC',
                customCode: customCode.trim() || null,
                chestId: chestId || null,
                chestQuantity: chestId ? Number(chestQuantity || 1) : 0,
                itemId: itemId || null,
                itemQuantity: itemId ? Number(itemQuantity || 0) : 0,
                dualRodEarlyAccess,
              });
              setGenerated(r.codes.join('\n'));
              toast(`已生成 ${r.codes.length} 个礼包码`); onChanged();
            } catch (e: any) { toast(`生成失败：${e.message}`); }
          }}>生成礼包码</button>
          {generated && (
            <button className="secondary-button" type="button" onClick={() => {
              navigator.clipboard?.writeText(generated);
              toast('已复制全部礼包码到剪贴板');
            }}>一键复制</button>
          )}
        </div>
        {generated && (
          <div className="admin-cdk-output">
            <p className="muted">新生成的礼包码（玩家可在 设置 → CDK 兑换 使用）：</p>
            <pre>{generated}</pre>
          </div>
        )}
      </section>
      <section className="admin-panel">
        <h3>已生成礼包码（{cdks.length}）</h3>
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead><tr><th>兑换码</th><th>奖励</th><th>已用 / 上限</th><th>过期</th><th>操作</th></tr></thead>
            <tbody>
              {cdks.map((c) => (
                <tr key={c.code}>
                  <td className="mono">{c.code}</td>
                  <td>
                    {c.payload?.gold ? `金币 ${fmt(c.payload.gold)} ` : ''}
                    {c.payload?.relics ? `遗物 ${fmt(c.payload.relics)} ` : ''}
                    {c.payload?.fragments ? `碎片 ${fmt(c.payload.fragments)} ` : ''}
                    {c.payload?.chestId ? `宝箱 ${c.payload.chestId}×${c.payload.chestQuantity ?? c.payload.quantity ?? 1} ` : ''}
                    {c.payload?.itemId && c.payload?.itemQuantity ? `材料 ${c.payload.itemId}×${c.payload.itemQuantity} ` : ''}
                    {c.payload?.dualRodEarlyAccess ? '双属性鱼竿购买资格' : ''}
                  </td>
                  <td className="mono">{c.redemptions} / {c.maxRedemptions}</td>
                  <td>{c.expiresAt ? c.expiresAt.slice(0, 10) : '永不过期'}</td>
                  <td><button className="danger-button" type="button" onClick={async () => {
                    if (!confirm(`确认撤销礼包码「${c.code}」？`)) return;
                    try {
                      await apiPost(`/api/admin/cdks/${encodeURIComponent(c.code)}/revoke`, {});
                      toast('已撤销'); onChanged();
                    } catch (e: any) { toast(`撤销失败：${e.message}`); }
                  }}>撤销</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function AdminEventsTab({ toast, onChanged }: { toast: (s: string) => void; onChanged: () => void }) {
  const [resourceType, setResourceType] = useState('fish');
  const [target, setTarget] = useState('1000000');
  const [weatherId, setWeatherId] = useState('arcane_surge');
  const [buffType, setBuffType] = useState('experience');
  const [buffBp, setBuffBp] = useState('3000');
  const [buffHours, setBuffHours] = useState('4');
  const [activeBuffs, setActiveBuffs] = useState<any[]>([]);
  const [lightMinutes, setLightMinutes] = useState('60');
  const [broadcastMsg, setBroadcastMsg] = useState('');
  const [broadcastMin, setBroadcastMin] = useState('30');

  const loadBuffs = async () => {
    const r = await apiGet<any>('/api/admin/global-buffs').catch(() => null);
    setActiveBuffs(r?.items ?? []);
  };
  useEffect(() => { loadBuffs(); }, []);

  return (
    <div className="admin-panels">
      <section className="admin-panel">
        <h3>奥术献祭 · 开新一轮</h3>
        <div className="admin-toolbar">
          <label>资源
            <select value={resourceType} onChange={(e) => setResourceType(e.target.value)}>
              <option value="fish">鱼</option><option value="gold">金币</option><option value="relic">遗物</option>
            </select>
          </label>
          <label>目标值 <input value={target} onChange={(e) => setTarget(e.target.value)} /></label>
          <button className="primary-button" type="button" onClick={async () => {
            await apiPost('/api/admin/events/sacrifice/round', { resourceType, target: Number(target) });
            toast('已开启新一轮献祭'); onChanged();
          }}>开启</button>
          <button className="secondary-button" type="button" onClick={async () => {
            await apiPost('/api/admin/events/sacrifice/complete', {});
            toast('已强制完成当前轮'); onChanged();
          }}>强制完成当前轮</button>
        </div>
      </section>

      <section className="admin-panel">
        <h3>天气覆盖</h3>
        <div className="admin-toolbar">
          <label>天气
            <select value={weatherId} onChange={(e) => setWeatherId(e.target.value)}>
              {Object.entries(WEATHER_LABELS).map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
          </label>
          <button className="primary-button" type="button" onClick={async () => {
            await apiPost('/api/admin/weather/override', { weatherId });
            toast(`已覆盖全服天气为 ${WEATHER_LABELS[weatherId] ?? weatherId}（24 小时）`);
          }}>覆盖全服</button>
          <button className="secondary-button" type="button" onClick={async () => {
            await apiPost('/api/admin/weather/clear-override', {});
            toast('已清除天气覆盖');
          }}>清除覆盖</button>
        </div>
      </section>

      <section className="admin-panel">
        <h3>全服增益（当前生效 {activeBuffs.length} 条）</h3>
        <div className="admin-toolbar">
          <label>类型
            <select value={buffType} onChange={(e) => setBuffType(e.target.value)}>
              {Object.entries(BUFF_LABELS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </label>
          <label>幅度基点（100 = 1%）<input value={buffBp} onChange={(e) => setBuffBp(e.target.value)} /></label>
          <label>时长（小时）<input value={buffHours} onChange={(e) => setBuffHours(e.target.value)} /></label>
          <button className="primary-button" type="button" onClick={async () => {
            await apiPost('/api/admin/global-buff', { buffType, bonusBasisPoints: Number(buffBp), durationHours: Number(buffHours) });
            toast('已开启全服增益'); loadBuffs();
          }}>开启</button>
        </div>
        {activeBuffs.length > 0 && (
          <div className="admin-table-wrap" style={{ marginTop: 10 }}>
            <table className="admin-table">
              <thead><tr><th>类型</th><th>幅度</th><th>截止时间</th><th>操作</th></tr></thead>
              <tbody>
                {activeBuffs.map((b) => (
                  <tr key={b.id}>
                    <td>{BUFF_LABELS[b.buffType] ?? b.buffType}</td>
                    <td className="mono">+{(b.bonusBasisPoints / 100).toFixed(1)}%</td>
                    <td className="mono">{b.endsAt?.slice(0, 19).replace('T', ' ')}</td>
                    <td><button className="danger-button" type="button" onClick={async () => {
                      await api(`/api/admin/global-buffs/${b.id}`, { method: 'DELETE' });
                      toast('已撤销该全服增益'); loadBuffs();
                    }}>撤销</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="admin-panel">
        <h3>灯塔照明控制</h3>
        <div className="admin-toolbar">
          <label>延长照明（分钟）<input value={lightMinutes} onChange={(e) => setLightMinutes(e.target.value)} /></label>
          <button className="primary-button" type="button" onClick={async () => {
            const r = await apiPost<any>('/api/admin/lighthouse/light', { minutes: Number(lightMinutes || 60) });
            toast(`已点亮灯塔至 ${r.litUntil?.slice(0, 19).replace('T', ' ')}`);
          }}>点亮灯塔</button>
        </div>
      </section>

      <section className="admin-panel">
        <h3>全服通知播报</h3>
        <div className="admin-toolbar">
          <input style={{ minWidth: 300 }} placeholder="输入全服播报内容…" value={broadcastMsg} onChange={(e) => setBroadcastMsg(e.target.value)} />
          <label>持续（分钟）<input style={{ width: 70 }} value={broadcastMin} onChange={(e) => setBroadcastMin(e.target.value)} /></label>
          <button className="primary-button" type="button" onClick={async () => {
            if (!broadcastMsg.trim()) return;
            await apiPost('/api/admin/broadcast', { message: broadcastMsg.trim(), minutes: Number(broadcastMin || 30) });
            setBroadcastMsg('');
            toast('已发送全服播报');
          }}>发送播报</button>
        </div>
      </section>

      <section className="admin-panel">
        <h3>排行榜</h3>
        <div className="admin-toolbar">
          <button className="primary-button" type="button" onClick={async () => {
            await apiPost('/api/admin/leaderboards/regenerate', {});
            toast('排行榜已重新生成'); onChanged();
          }}>重新生成今日排行榜</button>
        </div>
      </section>
    </div>
  );
}
