/* Target articulation illustrations for Japanese sounds.
   These are textbook-style targets drawn from parameters. Nothing here is
   measured from the learner; the UI must say so wherever they appear. */
(() => {
  'use strict';
  // side: jaw opening (0–14), tongue hump x/y, tip x/y, lip protrusion, lip gap, velum lowered
  // front: mouth width (px), opening height, lip rounding (0–1), teeth visible
  const S = {
    a: {kana:'あ', name:'a', title:'Open “a”', side:{jaw:13,hx:78,hy:70,tx:36,ty:84,pro:0,gap:12}, front:{w:46,h:28,round:.1,teeth:false},
        tip:'Jaw relaxed and open, tongue low and flat behind the lower teeth. Lips neutral.'},
    i: {kana:'い', name:'i', title:'Spread “i”', side:{jaw:2,hx:58,hy:42,tx:35,ty:72,pro:-2,gap:3}, front:{w:54,h:7,round:0,teeth:true},
        tip:'Tongue front raised close to the hard palate. Lips slightly spread, teeth almost together. Keep it short and crisp.'},
    u: {kana:'う', name:'u', title:'Compressed “u”', side:{jaw:3,hx:92,hy:44,tx:40,ty:80,pro:0,gap:3}, front:{w:36,h:6,round:.35,teeth:false},
        tip:'Back of the tongue raised. Lips are close together and lightly compressed, but not pushed forward into a round “oo”.'},
    e: {kana:'え', name:'e', title:'Mid “e”', side:{jaw:7,hx:62,hy:54,tx:35,ty:76,pro:-1,gap:7}, front:{w:50,h:15,round:0,teeth:true},
        tip:'Tongue front at mid height, jaw half open. Lips relaxed or lightly spread; a pure vowel with no glide into “ei”.'},
    o: {kana:'お', name:'o', title:'Rounded “o”', side:{jaw:8,hx:90,hy:54,tx:40,ty:84,pro:5,gap:8}, front:{w:30,h:22,round:.85,teeth:false},
        tip:'Tongue back at mid height. Lips moderately rounded and only a little forward. Hold steady; do not glide into “ou”.'},
    r: {kana:'ら', name:'r', title:'Tap “r”', side:{jaw:5,hx:70,hy:56,tx:41,ty:46,pro:0,gap:6}, front:{w:42,h:13,round:.1,teeth:true},
        tip:'The tongue tip flicks once against the ridge behind the upper teeth. A quick tap, between English “d” and “l”; no rolling and no curled-back “r”.'},
    f: {kana:'ふ', name:'f', title:'Two-lip “f”', side:{jaw:2,hx:90,hy:46,tx:40,ty:80,pro:0,gap:1}, front:{w:34,h:3,round:.3,teeth:false},
        tip:'Air passes between the two lips, as if gently blowing out a candle. The upper teeth do not touch the lower lip.'},
    sh: {kana:'し', name:'sh', title:'Palatal “shi”', side:{jaw:2,hx:58,hy:40,tx:40,ty:54,pro:0,gap:3}, front:{w:44,h:6,round:.1,teeth:true},
        tip:'The flat front of the tongue rises toward the hard palate, further back than English “s”. Lips stay relaxed rather than pushed out.'},
    ts: {kana:'つ', name:'ts', title:'“tsu” onset', side:{jaw:2,hx:84,hy:46,tx:37,ty:46,pro:0,gap:3}, front:{w:38,h:5,round:.3,teeth:true},
        tip:'Tongue tip seals behind the upper teeth, then releases into a hiss: t + s in one sound, followed by compressed u.'},
    n: {kana:'ん', name:'N', title:'Moraic “n”', side:{jaw:4,hx:104,hy:38,tx:40,ty:82,pro:0,gap:5,velum:true}, front:{w:40,h:8,round:.1,teeth:false},
        tip:'A full beat of nasal sound. Its place follows the next sound; at the end of a phrase the back of the tongue rises toward the soft palate and the tip stays low.'},
    q: {kana:'っ', name:'Q', title:'Held stop (small tsu)', side:{jaw:2,hx:82,hy:48,tx:36,ty:48,pro:0,gap:2}, front:{w:40,h:3,round:.1,teeth:false},
        tip:'Form the next consonant and hold it silently for one full beat before releasing. It is a pause in timing, not an extra sound.'},
    long: {kana:'ー', name:'ː', title:'Long vowel', side:{jaw:8,hx:78,hy:62,tx:36,ty:80,pro:0,gap:8}, front:{w:44,h:18,round:.2,teeth:false},
        tip:'Keep the same vowel shape for a second beat. Listen to the reference duration; long and short vowels change meaning.'},
  };
  const ORDER = ['a','i','u','e','o','r','f','sh','ts','n','q','long'];

  // Hiragana rows by vowel (katakana are mapped to hiragana first).
  const VOWEL = {};
  const rows = {a:'あかがさざただなはばぱまやらわゃぁ', i:'いきぎしじちぢにひびぴみりぃ', u:'うくぐすずつづぬふぶぷむゆるゅぅゔ',
                e:'えけげせぜてでねへべぺめれぇ', o:'おこごそぞとどのほぼぽもよろをょぉ'};
  for (const [v, chars] of Object.entries(rows)) for (const c of chars) VOWEL[c] = v;
  const SMALL = new Set('ゃゅょぁぃぅぇぉ');
  const hira = s => [...(s || '')].map(c => { const n = c.codePointAt(0); return n >= 0x30a1 && n <= 0x30f6 ? String.fromCodePoint(n - 0x60) : c; });

  /** Split kana into morae and list which guide sounds appear, with example morae. */
  function forKana(kana) {
    const chars = hira(kana), morae = [];
    for (const c of chars) {
      if (SMALL.has(c) && morae.length) morae[morae.length - 1] += c; else morae.push(c);
    }
    const hits = new Map(), add = (id, m) => { if (!hits.has(id)) hits.set(id, []); if (!hits.get(id).includes(m)) hits.get(id).push(m); };
    morae.forEach((m, i) => {
      const last = m.at(-1), first = m[0];
      if (first === 'ん') return add('n', m);
      if (first === 'っ') return add('q', m + (morae[i + 1] || ''));
      if (first === 'ー') return add('long', (morae[i - 1] || '') + m);
      if ('らりるれろ'.includes(first)) add('r', m);
      if (first === 'ふ') add('f', m);
      if ('しじち'.includes(first)) add('sh', m);
      if (first === 'つ') add('ts', m);
      const v = VOWEL[last];
      if (v) add(v, m);
      // Doubled vowels such as こう/ねえ read as one long vowel.
      const prev = morae[i - 1];
      if (prev && (first === 'う' && VOWEL[prev.at(-1)] === 'o' || first === 'い' && VOWEL[prev.at(-1)] === 'e' ||
                   first === VOWEL[prev.at(-1)] && 'あいうえお'.includes(first))) add('long', prev + m);
    });
    return ORDER.filter(id => hits.has(id)).map(id => ({id, examples: hits.get(id).slice(0, 4)}));
  }
  const canRead = text => /[ぁ-ゖァ-ー]/.test(text || '') && !/[一-鿿]/.test(text || '');

  function side(p) {
    // Facing left. Upper jaw fixed; lower jaw, lower lip and tongue floor drop by `jaw`.
    const j = p.jaw, pro = p.pro, ly = 47 + p.gap, lx = 13 - pro, floor = 90 + j;
    const sh = y => y + j * .35;   // the tongue rides partly on the jaw
    const tongue = `M126 114 C126 ${sh(p.hy) + 22} ${p.hx + 26} ${sh(p.hy)} ${p.hx} ${sh(p.hy)}`
      + ` C${p.hx - 20} ${sh(p.hy)} ${p.tx + 12} ${sh(p.ty) - 6} ${p.tx} ${sh(p.ty)}`
      + ` C${p.tx - 4} ${sh(p.ty) + 7} ${p.tx + 2} ${floor} ${p.tx + 14} ${floor} L104 ${floor + 6} L126 114 Z`;
    const velum = p.velum ? 'M106 31 Q118 36 117 52' : 'M106 31 Q120 33 126 42';
    return `<svg viewBox="0 0 150 124" class="side" role="img" aria-label="Side view target: ${p.label}">
      <path d="M12 8 Q20 20 16 30 Q${11 - pro} 34 ${lx} 38" class="skin"/>
      <path d="M${lx} 38 Q${lx + 2} 33 22 34 Q28 36 30 40 L30 45 Q22 47 ${lx} 46 Q${lx - 2} 42 ${lx} 38Z" class="lip"/>
      <path d="M27 38 L32 38 L31.5 48 L28 47.5Z" class="tooth"/>
      <path d="M31 40 Q40 29 62 27 Q90 24 106 31" class="palate"/><path d="${velum}" class="palate velum"/>
      <path d="M129 42 L129 122" class="palate"/>
      <path d="M28 ${ly + 2} L32 ${ly + 1} L32 ${ly + 10} L28 ${ly + 10}Z" class="tooth"/>
      <path d="M${lx} ${ly} Q22 ${ly - 1} 29 ${ly + 1} L29 ${ly + 6} Q22 ${ly + 13} ${lx + 1} ${ly + 10} Q${lx - 2} ${ly + 5} ${lx} ${ly}Z" class="lip"/>
      <path d="M${lx + 1} ${ly + 10} Q16 ${ly + 30} 24 ${98 + j} Q40 ${106 + j} 70 ${104 + j * .6} L112 108" class="skin"/>
      <path d="${tongue}" class="tongue"/>
      <text x="1" y="80" class="tiny">lips</text><text x="52" y="20" class="tiny">hard palate</text><text x="106" y="22" class="tiny">soft</text>
    </svg>`;
  }
  function front(p) {
    const w = p.w, h = p.h, r = p.round, cx = 60, cy = 40, lip = 7 + r * 4;
    const ox = w / 2, oy = Math.max(1.5, h / 2), bulge = ox * (.25 + r * .5);
    const opening = `M${cx - ox} ${cy} C${cx - ox + bulge} ${cy - oy * 1.25} ${cx + ox - bulge} ${cy - oy * 1.25} ${cx + ox} ${cy}`
      + ` C${cx + ox - bulge} ${cy + oy * 1.25} ${cx - ox + bulge} ${cy + oy * 1.25} ${cx - ox} ${cy}Z`;
    const outer = `M${cx - ox - lip} ${cy} C${cx - ox} ${cy - oy - lip * 1.6} ${cx + ox} ${cy - oy - lip * 1.6} ${cx + ox + lip} ${cy}`
      + ` C${cx + ox} ${cy + oy + lip * 1.8} ${cx - ox} ${cy + oy + lip * 1.8} ${cx - ox - lip} ${cy}Z`;
    const teeth = p.teeth ? `<clipPath id="m${w}${h}"><path d="${opening}"/></clipPath><rect x="${cx - ox}" y="${cy - oy - 2}" width="${w}" height="${Math.min(oy + 1, 5)}" class="teeth" clip-path="url(#m${w}${h})"/>` : '';
    return `<svg viewBox="0 0 120 80" class="front" role="img" aria-label="Front view target lips: ${p.label}">
      <path d="${outer}" class="lips"/><path d="${opening}" class="cavity"/>${teeth}</svg>`;
  }
  function render(id) {
    const s = S[id]; if (!s) return '';
    return `<div class="mouthArt">${front({...s.front, label: s.title})}${side({...s.side, label: s.title})}</div>`;
  }
  window.MouthGuide = Object.freeze({sounds: S, order: ORDER, forKana, canRead, render});
})();
