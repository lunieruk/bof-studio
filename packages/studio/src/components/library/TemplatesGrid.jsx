"use client";

import React, { useState } from 'react';
import {
  fetchTemplates, groupTemplatesByDate, templatePersonas, templateFileUrl, verdictTone,
} from '../../library.js';
import { Empty, ErrorBox, Pill, Spinner, Thumb, useLoad } from './ui.jsx';
import TemplateDetail from './TemplateDetail.jsx';

const selectCls = 'bg-white/5 border border-white/10 rounded-lg px-2 py-1.5 text-xs text-white/80';

export default function TemplatesGrid({ active }) {
  const [date, setDate] = useState('');
  const [persona, setPersona] = useState('');
  const [openId, setOpenId] = useState(null);
  const { data, error, loading, reload } = useLoad(() => fetchTemplates({ date, persona }), [date, persona], active);

  if (openId) return <TemplateDetail id={openId} onBack={() => setOpenId(null)} />;
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const templates = data?.templates || [];
  const dates = data?.dates || [];
  const groups = groupTemplatesByDate(templates);
  return (
    <div className="p-4">
      <div className="flex items-center gap-2 mb-4">
        <select className={selectCls} value={date} onChange={(e) => setDate(e.target.value)} aria-label="Date">
          <option value="">All dates</option>
          {dates.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
        <select className={selectCls} value={persona} onChange={(e) => setPersona(e.target.value)} aria-label="Persona">
          <option value="">All personas</option>
          {[...new Set([...templatePersonas(templates), persona].filter(Boolean))].sort().map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <span className="text-[11px] text-white/30">{templates.length} videos</span>
      </div>
      {!groups.length ? (
        <Empty title="Library not set up on this server, or nothing matches" hint="Templates appear after the night-shift sync." />
      ) : groups.map((g) => (
        <section key={g.date} className="mb-6">
          <h3 className="text-xs uppercase tracking-wide text-white/40 mb-2">{g.date}</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {g.items.map((t) => (
              <div key={t.id}>
                <Thumb src={t.poster ? templateFileUrl(t.id, 'poster.jpg') : ''} alt={t.product} aspect="aspect-[9/16]" onClick={() => setOpenId(t.id)}>
                  {!t.poster && <span className="absolute inset-0 flex items-center justify-center text-[11px] text-white/30">No poster</span>}
                </Thumb>
                <div className="mt-1 text-xs text-white/80 truncate">{t.product || t.vid || t.slot}</div>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <span className="text-[11px] text-white/40 truncate">{t.persona}</span>
                  {t.klass && <Pill tone={verdictTone(t.klass)}>{t.klass}</Pill>}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
