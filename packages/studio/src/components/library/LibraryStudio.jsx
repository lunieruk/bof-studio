"use client";

import React, { useState } from 'react';
import PersonaRefs from './PersonaRefs.jsx';
import RoomsGrid from './RoomsGrid.jsx';
import TemplatesGrid from './TemplatesGrid.jsx';

const SECTIONS = [
  { id: 'people', label: 'People', Comp: PersonaRefs },
  { id: 'rooms', label: 'Rooms', Comp: RoomsGrid },
  { id: 'templates', label: 'Templates', Comp: TemplatesGrid },
];

// `active` is true while the Library tab is showing; data loads only then (the shell keeps tabs mounted).
export default function LibraryStudio({ active = true }) {
  const [section, setSection] = useState('people');
  const [visited, setVisited] = useState({ people: true });
  const pick = (id) => { setSection(id); setVisited((v) => ({ ...v, [id]: true })); };
  return (
    <div className="h-full w-full flex flex-col bg-[#030303] text-white">
      <div className="flex items-center gap-1 px-4 py-3 border-b border-white/5">
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" onClick={() => pick(s.id)}
            className={`px-4 py-1.5 rounded-lg text-sm transition-colors ${section === s.id ? 'bg-white/10 text-white' : 'text-white/50 hover:text-white hover:bg-white/5'}`}>
            {s.label}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        {SECTIONS.map(({ id, Comp }) => (
          <div key={id} className={section === id ? 'h-full' : 'hidden'}>
            {visited[id] && <Comp active={active && section === id} />}
          </div>
        ))}
      </div>
    </div>
  );
}
