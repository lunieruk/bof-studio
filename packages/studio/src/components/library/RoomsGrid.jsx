"use client";

import React, { useRef, useState } from 'react';
import {
  fetchRooms, sortRooms, roomImageUrl, attachRoom, sendAttach, uploadRoom, patchRoom, deleteRoom,
  fileToBase64, defaultRoomName, MAX_UPLOAD_BYTES, MAX_ROOM_NAME,
} from '../../library.js';
import { Btn, Empty, ErrorBox, Spinner, Thumb, useLoad } from './ui.jsx';

export default function RoomsGrid({ active }) {
  const [status, setStatus] = useState('saved');
  const { data, error, loading, reload } = useLoad(() => fetchRooms(status), [status], active);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);

  const run = async (fn) => {
    setBusy(true); setMsg(null);
    try { await fn(); reload(); } catch (e) { setMsg(e.message || String(e)); } finally { setBusy(false); }
  };

  const onFile = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) { setMsg('Picture too big (max 6.5 MB).'); return; }
    const name = window.prompt('Name this room', defaultRoomName(file.name));
    if (!name || !name.trim()) return;
    if (name.trim().length > MAX_ROOM_NAME) { setMsg(`A room name is at most ${MAX_ROOM_NAME} characters.`); return; }
    run(async () => { await uploadRoom({ name: name.trim(), imageBase64: await fileToBase64(file) }); setStatus('saved'); });
  };

  const rename = (room) => {
    const name = window.prompt('Rename room', room.name || '');
    if (name && name.trim().length > MAX_ROOM_NAME) { setMsg(`A room name is at most ${MAX_ROOM_NAME} characters.`); return; }
    if (name && name.trim() && name.trim() !== room.name) run(() => patchRoom(room.id, { name: name.trim() }));
  };
  const remove = (room) => {
    if (window.confirm(`Remove "${room.name}" from the library?`)) run(() => deleteRoom(room.id));
  };

  const rooms = sortRooms(data);
  return (
    <div className="p-4">
      <div className="flex items-center gap-2 mb-4">
        {['saved', 'waiting'].map((s) => (
          <button key={s} type="button" onClick={() => setStatus(s)}
            className={`px-3 py-1.5 rounded-lg text-xs capitalize ${status === s ? 'bg-white/10 text-white' : 'text-white/50 hover:bg-white/5'}`}>{s}</button>
        ))}
        <div className="flex-1" />
        <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
        <Btn tone="primary" disabled={busy} onClick={() => fileRef.current?.click()}>Upload a room</Btn>
      </div>
      {msg && <div className="mb-3 text-xs text-red-300">{msg}</div>}
      {loading && !data ? <Spinner /> : error ? <ErrorBox error={error} onRetry={reload} />
        : !rooms.length ? (
          <Empty title={status === 'waiting' ? 'Nothing waiting' : 'No saved rooms yet'}
            hint={status === 'saved' ? 'Upload one, or add from Waiting.' : 'Imported rooms that need your yes appear here.'} />
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {rooms.map((r) => (
              <div key={r.id} className="space-y-1.5">
                <Thumb src={roomImageUrl(r.id, true)} alt={r.name} aspect="aspect-[3/4]" />
                <div className="text-xs text-white/70 truncate" title={r.name}>{r.name}</div>
                <div className="flex flex-wrap gap-1">
                  <Btn tone="primary" onClick={() => sendAttach(attachRoom(r))}>Use this room</Btn>
                  {status === 'waiting' && <Btn disabled={busy} onClick={() => run(() => patchRoom(r.id, { status: 'saved' }))}>Add to rooms</Btn>}
                  <Btn disabled={busy} onClick={() => rename(r)}>Rename</Btn>
                  <Btn tone="danger" disabled={busy} onClick={() => remove(r)}>Remove</Btn>
                </div>
              </div>
            ))}
          </div>
        )}
    </div>
  );
}
