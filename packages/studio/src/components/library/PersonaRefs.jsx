"use client";

import React, { useState } from 'react';
import {
  fetchPersonas, fetchPersonaRefs, groupPersonas, sortRefs,
  personaRefImageUrl, attachPersonaRef, sendAttach,
} from '../../library.js';
import { Btn, Empty, ErrorBox, Spinner, Thumb, useLoad } from './ui.jsx';

function PersonaButton({ p, active, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full text-left px-3 py-2 rounded-lg text-sm flex items-center justify-between transition-colors ${
        active ? 'bg-white/10 text-white' : 'text-white/60 hover:bg-white/5'
      }`}
    >
      <span className="truncate">{p.name || p.id}</span>
      {p.refCount != null && <span className="text-[10px] text-white/30">{p.refCount}</span>}
    </button>
  );
}

function RefViewer({ persona, refItem, onClose }) {
  const use = (role) => sendAttach(attachPersonaRef(persona, refItem, role));
  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-[#0b0b0c] border border-white/10 rounded-2xl max-w-3xl w-full max-h-full overflow-auto p-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <div className="text-sm text-white/80">{persona.name || persona.id} - {refItem.label || refItem.id}</div>
          <Btn onClick={onClose}>Close</Btn>
        </div>
        <img src={personaRefImageUrl(persona.id, refItem.id)} alt={refItem.label || ''} className="w-full max-h-[70vh] object-contain rounded-lg bg-black" />
        <div className="flex gap-2 mt-3">
          <Btn tone="primary" onClick={() => use('face')}>Use as face</Btn>
          <Btn onClick={() => use('ref')}>Add as reference</Btn>
        </div>
      </div>
    </div>
  );
}

function RefGrid({ personaStub }) {
  const { data, error, loading, reload } = useLoad(() => fetchPersonaRefs(personaStub.id), [personaStub.id]);
  const [open, setOpen] = useState(null);
  if (loading) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const persona = { ...personaStub, ...(data?.persona || {}) };
  const refs = sortRefs(data?.refs);
  if (!refs.length) return <Empty title="No reference pictures yet" />;
  return (
    <>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 p-4">
        {refs.map((r) => (
          <div key={r.id}>
            <Thumb src={personaRefImageUrl(persona.id, r.id, true)} alt={r.label} onClick={() => setOpen(r)}>
              {r.isDefault && <span className="absolute top-1.5 left-1.5 text-[9px] px-1.5 py-0.5 rounded bg-[#22d3ee] text-black">default</span>}
            </Thumb>
            <div className="mt-1 text-[11px] text-white/50 truncate">{r.label || r.id} <span className="text-white/25">{r.kind}</span></div>
          </div>
        ))}
      </div>
      {open && <RefViewer persona={persona} refItem={open} onClose={() => setOpen(null)} />}
    </>
  );
}

export default function PersonaRefs({ active }) {
  const { data, error, loading, reload } = useLoad(fetchPersonas, [], active);
  const [selId, setSelId] = useState(null);
  const [showRetired, setShowRetired] = useState(false);
  if (loading && !data) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const { active: act, retired } = groupPersonas(data);
  if (!act.length && !retired.length) return <Empty title="Library not set up on this server" hint="No personas found." />;
  const sel = [...act, ...retired].find((p) => p.id === selId) || act[0] || retired[0];
  return (
    <div className="flex h-full min-h-0">
      <div className="w-48 shrink-0 border-r border-white/5 p-2 overflow-y-auto">
        {act.map((p) => <PersonaButton key={p.id} p={p} active={sel.id === p.id} onClick={() => setSelId(p.id)} />)}
        {retired.length > 0 && (
          <>
            <button type="button" onClick={() => setShowRetired((v) => !v)} className="w-full text-left px-3 py-2 mt-2 text-[11px] uppercase tracking-wide text-white/30 hover:text-white/50">
              {showRetired ? '▾' : '▸'} Retired ({retired.length})
            </button>
            {showRetired && retired.map((p) => <PersonaButton key={p.id} p={p} active={sel.id === p.id} onClick={() => setSelId(p.id)} />)}
          </>
        )}
      </div>
      <div className="flex-1 min-w-0 overflow-y-auto">
        <RefGrid key={sel.id} personaStub={sel} />
      </div>
    </div>
  );
}
