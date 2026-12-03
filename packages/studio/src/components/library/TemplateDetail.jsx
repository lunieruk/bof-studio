"use client";

import React, { useState } from 'react';
import { fetchTemplate, templateFileUrl, verdictTone, canUseInStudio, studioUnusableReason, sendTemplateAttach } from '../../library.js';
import { Btn, ErrorBox, Pill, Spinner, useLoad } from './ui.jsx';

function Block({ block }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(block.text || ''); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* clipboard blocked */ }
  };
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
      <div className="flex items-center justify-between mb-1.5">
        <span className="text-[11px] uppercase tracking-wide text-[#22d3ee]">{block.label}</span>
        <Btn onClick={copy}>{copied ? 'Copied' : 'Copy'}</Btn>
      </div>
      <pre className="whitespace-pre-wrap break-words text-xs text-white/70 font-sans leading-relaxed">{block.text}</pre>
    </div>
  );
}

// "Use in Studio" shows only for a night-shift Omni template that has its source clip (library.js canUseInStudio).
// It loads everything that video was made from into Video Studio and switches to that tab.
export default function TemplateDetail({ id, onBack }) {
  const { data: t, error, loading, reload } = useLoad(() => fetchTemplate(id), [id]);
  if (loading) return <Spinner />;
  if (error) return <div><div className="p-4"><Btn onClick={onBack}>Back</Btn></div><ErrorBox error={error} onRetry={reload} /></div>;
  if (!t) return null;
  const files = t.files || [];
  const preview = files.find((f) => f.role === 'preview');
  const check = files.find((f) => f.role === 'check');
  const inputs = files.filter((f) => ['product', 'room', 'ref'].includes(f.role));
  const pictures = t.studio?.pictures;
  const tone = verdictTone(t.class || t.klass);
  return (
    <div className="p-4 max-w-5xl mx-auto">
      <div className="flex items-center gap-3 mb-4">
        <Btn onClick={onBack}>Back</Btn>
        <div className="text-sm text-white/80">{t.product || t.vid || t.slot}</div>
        <span className="text-xs text-white/40">{t.persona} - {t.date}</span>
        {(t.class || t.klass) && <Pill tone={tone}>{t.class || t.klass}</Pill>}
        <div className="flex-1" />
        {canUseInStudio(t) && (
          <Btn tone="primary" title="Open Video Studio with this video's prompt, her pictures, product, room and the clip it copied" onClick={() => sendTemplateAttach({ id: t.id || id, studio: t.studio })}>Use in Studio</Btn>
        )}
      </div>
      {studioUnusableReason(t) && (
        <div className="mb-4 rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200" role="status" data-testid="studio-unusable">
          Not available in Studio: {studioUnusableReason(t)}
        </div>
      )}
      <div className="grid md:grid-cols-[minmax(0,320px)_1fr] gap-5">
        <div className="space-y-3">
          {preview ? (
            <video controls preload="metadata" poster={files.some((f) => f.role === 'poster') ? templateFileUrl(id, 'poster.jpg') : undefined}
              src={templateFileUrl(id, preview.name)} className="w-full rounded-xl bg-black aspect-[9/16]" />
          ) : <div className="text-xs text-white/30">No preview video</div>}
          {check && (
            <div>
              <div className="text-[11px] uppercase tracking-wide text-white/40 mb-1">Checker image</div>
              <img src={templateFileUrl(id, check.name)} alt="Checker" loading="lazy" className="w-full rounded-lg border border-white/10" />
            </div>
          )}
        </div>
        <div className="space-y-4 min-w-0">
          {t.why && (
            <div className="rounded-xl border border-white/10 p-3">
              <div className="text-[11px] uppercase tracking-wide text-white/40 mb-1">Verdict</div>
              <div className="text-sm text-white/70">{t.why}</div>
            </div>
          )}
          {inputs.length > 0 && (
            <div>
              <div className="text-[11px] uppercase tracking-wide text-white/40 mb-1.5">Input pictures</div>
              <div className="flex flex-wrap gap-2">
                {inputs.map((f) => (
                  <a key={f.name} href={templateFileUrl(id, f.name)} target="_blank" rel="noreferrer" className="block w-24">
                    <img src={templateFileUrl(id, f.name)} alt={f.role} loading="lazy" className="w-24 h-32 object-cover rounded-lg border border-white/10" />
                    <div className="text-[10px] text-white/40 mt-0.5 capitalize">{f.role}</div>
                  </a>
                ))}
              </div>
            </div>
          )}
          <div>
            <div className="text-[11px] uppercase tracking-wide text-white/40 mb-1.5">How it was built</div>
            <div className="space-y-2">
              {(t.blocks || []).length ? t.blocks.map((b, i) => <Block key={`${b.label}-${i}`} block={b} />)
                : <div className="text-xs text-white/30">No prompt recorded.</div>}
            </div>
          </div>
          <div className="flex flex-wrap gap-4 text-xs text-white/40">
            {t.resolution && <span>Resolution: {t.resolution}</span>}
            {t.credits != null && <span>Credits: {t.credits}</span>}
            {pictures && <span>{pictures.length} Studio pictures</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
