"use client";

import { useEffect, useRef, useState } from "react";

// Compact room chip for the image studio: shows the room in use ("No room" when none), opens a
// grid of saved rooms, picking one goes through the same path as a Library 'room' attach.
// Hidden when the rooms list is empty or the API is missing (older server).
// Lives beside PromptWriterBar, never inside it.
export default function RoomPicker({ room, busy = false, disabled = false, onPick, onClear }) {
  const [rooms, setRooms] = useState(null); // null = loading; [] = hide
  const [open, setOpen] = useState(false);
  const boxRef = useRef(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/bof/library/rooms", { cache: "no-store" });
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (alive) setRooms(Array.isArray(data?.rooms) ? data.rooms : []);
      } catch {
        if (alive) setRooms([]);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Refresh when opened, so a room saved a moment ago is there.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    fetch("/api/bof/library/rooms", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (alive && Array.isArray(d?.rooms)) setRooms(d.rooms);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = (e) => {
      if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  if (!rooms || rooms.length === 0) return null;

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
            <img src={`${imageSrc(room)}?thumb=1`} alt="" className="h-5 w-5 rounded object-cover" />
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
      <span className="text-[10px] leading-tight text-white/35">Rooms work in Stylist and Auto (Write is free text)</span>
      {open && (
        <div className="absolute bottom-full left-0 z-30 mb-2 max-h-72 w-72 overflow-y-auto rounded-xl border border-white/10 bg-[#111] p-2 shadow-2xl">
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
