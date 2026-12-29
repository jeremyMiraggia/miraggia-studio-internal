'use client'
/** Onglet 🩹 Retouches Photoshop : un visuel (RetoucheUnit) ou deux dossiers (RetoucheBatch). */
import { useState } from 'react'
import RetoucheUnit from './RetoucheUnit'
import RetoucheBatch from './RetoucheBatch'

export default function RetouchePhotoshopTab() {
  const [mode, setMode] = useState<'unit' | 'batch'>('unit')
  return (
    <div style={{ maxWidth: 1200 }}>
      <h2 style={{ margin: '0 0 4px', color: '#0D4A5C' }}>🩹 Retouches Photoshop</h2>
      <p style={{ fontSize: 13, color: '#6B7280', margin: '0 0 12px' }}>
        Garde l&apos;image de bonne qualité et n&apos;y recolle que la partie du produit qui a changé sur l&apos;autre image. Le visuel final se crée tout seul, sans IA ni crédit.
      </p>
      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        {([['unit', '🖼 Un visuel'], ['batch', '📁 Batch']] as const).map(([m, t]) => (
          <button key={m} onClick={() => setMode(m)} style={{ padding: '8px 14px', borderRadius: 8, border: '1px solid #D1D5DB', fontSize: 13, fontWeight: 600, cursor: 'pointer', background: mode === m ? '#0D4A5C' : '#fff', color: mode === m ? '#fff' : '#374151' }}>{t}</button>
        ))}
      </div>
      {/* Les deux restent montés : changer de mode ne perd ni le lot ni la retouche en cours */}
      <div style={{ display: mode === 'unit' ? 'block' : 'none' }}><RetoucheUnit /></div>
      <div style={{ display: mode === 'batch' ? 'block' : 'none' }}><RetoucheBatch /></div>
    </div>
  )
}
