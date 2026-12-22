import React, { useState } from 'react';
import type { PlayerMeta, TeamMeta } from '@fulcrum/core';

interface StartPanelProps {
  players: readonly PlayerMeta[];
  teams: readonly TeamMeta[];
  onStart: (playerId: string) => void;
}

/**
 * Landing state when no example question fits the loaded roster. The subject is the user's explicit
 * choice: nothing is preselected (AGENTS rule 20).
 */
export const StartPanel: React.FC<StartPanelProps> = ({ players, teams, onStart }) => {
  const [playerId, setPlayerId] = useState('');
  return (
    <form
      className="panel start-panel"
      aria-label="Choose a player"
      onSubmit={(e) => {
        e.preventDefault();
        if (playerId) onStart(playerId);
      }}
    >
      <p>No example questions fit this dataset. Choose a player here, or type a question above.</p>
      <label htmlFor="start-player">Player</label>
      <select id="start-player" value={playerId} onChange={(e) => setPlayerId(e.target.value)}>
        <option value="">Select a player…</option>
        {teams.map((team) => (
          <optgroup key={team.id} label={`${team.city} ${team.name}`}>
            {players
              .filter((p) => p.teamId === team.id)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
      <button id="start-submit" type="submit" className="btn btn-primary" disabled={!playerId}>
        Show on/off split
      </button>
    </form>
  );
};
