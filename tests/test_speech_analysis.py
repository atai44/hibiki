"""Deterministic signal fixtures for numerical contract checks, not demo data."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf
from analysis import analyze, compare


class SpeechAnalysisTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.t = np.arange(24000)/24000
        # A harmonic source resembles voiced speech. A pure sinusoid is an
        # ambiguous input to SwiftF0 and need not pass our confidence gate.
        self.sine = .25*sum(np.sin(2*np.pi*k*220*self.t)/k for k in range(1,12))

    def clip(self, data, name='phrase.wav'):
        p = Path(self.tmp.name)/name
        sf.write(p, data, 24000)
        return analyze(p)

    def test_model_runtime_error_falls_back_to_praat(self):
        class OrtFail(Exception):   # onnxruntime's errors derive from Exception only
            pass
        broken = type('Broken', (), {'detect': lambda *a, **k: (_ for _ in ()).throw(OrtFail('session failed'))})()
        with patch.dict(os.environ, {'PITCH_ENGINE': 'auto'}), patch('analysis._detector', return_value=broken):
            clip = self.clip(self.sine)
        self.assertTrue(clip['model'].startswith('Praat'))
        self.assertTrue(any(v for _, v in clip['pitch']))

    def test_bundled_model_and_spectrum(self):
        with patch.dict(os.environ, {'PITCH_ENGINE':'auto'}):
            clip = self.clip(np.column_stack((self.sine,self.sine)))
        self.assertIn('SwiftF0', clip['model'])
        voiced = [v for t,v in clip['pitch'] if v]
        self.assertGreater(len(voiced), 40)
        self.assertAlmostEqual(float(np.median(voiced)), 220, delta=5)
        spec = clip['spectrum']; db = np.array(spec['db'])
        self.assertEqual(db.shape, (len(spec['hz']), len(spec['time'])))
        self.assertLess(abs(spec['hz'][np.argmax(db.mean(axis=1))]-220), 55)
        self.assertEqual(float(db.max()), 0.)
        self.assertTrue(all(0<=v<=1 for v in clip['wave']))
        json.dumps(clip, allow_nan=False)
        self.assertIn('close in length', compare(clip,clip)['feedback'][0])

    def test_praat_register_normalization(self):
        with patch.dict(os.environ, {'PITCH_ENGINE':'praat'}):
            reference = self.clip(self.sine)
            take = self.clip(.25*np.sin(2*np.pi*330*self.t))
        self.assertIn('Praat', take['model'])
        self.assertIn('within two semitones', compare(reference,take)['feedback'][1])

    def test_silence_and_tiny_clips(self):
        for n in (12, 24000):
            c = self.clip(np.zeros(n))
            self.assertTrue(all(hz is None for t,hz in c['pitch']))
            self.assertIn('Too little', compare(c,c)['feedback'][0])
            json.dumps(c, allow_nan=False)

    def test_pace_ignores_outer_silence(self):
        ref = self.clip(self.sine)
        padded = self.clip(np.pad(self.sine, (12000, 12000)))
        self.assertIn('close in length', compare(ref, padded)['feedback'][0])
        stretched = self.clip(np.tile(self.sine,2))
        self.assertIn('longer', compare(ref,stretched)['feedback'][0])


if __name__ == '__main__':
    unittest.main()
