"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Compact room chip for the image studio: shows the room in use ("No room" when none), opens a
// grid of saved rooms, picking one goes through the same path as a Library 'room' attach.
// Stays visible with "No room" when the saved list is empty; hidden only when the server has no library (404).
// Lives beside PromptWriterBar, never inside it.
export default function RoomPicker({ room, busy = false, disabled = false, onPick, onClear, note }) {
  const [rooms, setRooms] = useState([]); // saved rooms; an empty list still shows the chip ("No room")
  const [off, setOff] = useState(false); // true only when the server has no library (404): chip hidden
  const [open, setOpen] = useState(false);
  const boxRef = useRef(null);

  const load = useCallback(async (alive = () => true) => {
    try {
      const res = await fetch("/api/bof/library/rooms", { cache: "no-store" });
      if (res.status === 404) { if (alive()) setOff(true); return; }
      if (!res.ok) return; // a passing error keeps what we have
      const data = await res.json();
      if (alive()) { setOff(false); setRooms(Array.isArray(data?.rooms) ? data.rooms : []); }
    } catch {
      // keep what we have
    }
  }, []);

  // Load on mount, and again whenever the Library tab (or "Add to rooms") changes the list.
  useEffect(() => {
    let live = true;
    const alive = () => live;
    load(alive);
    const onChanged = () => load(alive);
    window.addEventListener("bof:library-rooms-changed", onChanged);
    return () => {
      live = false;
      window.removeEventListener("bof:library-rooms-changed", onChanged);
    };
  }, [load]);

  // Refresh when opened, so a room saved a moment ago is there.
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    load(() => live);
    return () => {
      live = false;
    };
  }, [open, load]);

  useEffect(() => {
    if (!open) return;
    const close = (e) => {
      if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  if (off) return null;

  const imageSrc = (r) => `/api/bof/library/rooms/${encodeURIComponent(r.id)}/image`;

  return (
    <div ref={boxRef} className="relative inline-flex flex-col gap-0.5">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-white/80 hover:border-primary/50 disabled:opacity-40"
          aria-haspopup="true"
          aria-expanded={open}
        >
          {room ? (
            <img src={room.thumb || `${imageSrc(room)}?thumb=1`} alt="" className="h-5 w-5 rounded object-cover" />
          ) : null}
          <span className="max-w-[10rem] truncate">{busy ? "Attaching room..." : room ? room.name : "No room"}</span>
        </button>
        {room && (
          <button
            type="button"
            onClick={() => onClear?.()}
            className="text-[11px] text-white/50 hover:text-white"
          >
            Clear
          </button>
        )}
      </div>
      <span className="text-[10px] leading-tight text-white/35">{note ?? "Rooms work in Stylist and Auto (Write is free text)"}</span>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-2 max-h-72 w-72 overflow-y-auto rounded-xl border border-white/10 bg-[#111] p-2 shadow-2xl">
          {rooms.length === 0 && <div className="px-1 py-2 text-[11px] text-white/50">No saved rooms yet. Add some in the Library tab.</div>}
          <div className="grid grid-cols-3 gap-2">
            {rooms.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => {
                  setOpen(false);
                  onPick?.({ role: "room", src: imageSrc(r), name: r.name, roomId: r.id });
                }}
                className={`flex flex-col gap-1 rounded-lg border p-1 text-left hover:border-primary/60 ${
                  room?.id === r.id ? "border-primary" : "border-white/10"
                }`}
                title={r.name}
              >
                <img src={`${imageSrc(r)}?thumb=1`} alt="" loading="lazy" className="aspect-square w-full rounded object-cover bg-black/40" />
                <span className="truncate text-[10px] text-white/70">{r.name}</span>
              </button>
            ))}
          </div>
          <div className="mt-2 flex justify-end">
            <button type="button" onClick={() => { setOpen(false); onClear?.(); }} className="text-[11px] text-white/50 hover:text-white">
              Clear
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
