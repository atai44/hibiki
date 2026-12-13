import unittest
from unittest.mock import patch

from phone_feedback import _compare, phone_feedback


class PhoneFeedbackTests(unittest.TestCase):
    def test_disabled_without_reading_audio(self):
        with patch.dict('os.environ', {'SHADOW_PHONE_MODEL': '0'}):
            self.assertIn('off', phone_feedback(None, None)[0])

    def test_vowel_contrast_and_weak_evidence(self):
        ref = ('k a m i'.split(), [0.99]*4)
        take = ('k a m e'.split(), [0.99]*4)
        self.assertIn('/i/ in the reference with /e/', _compare(ref, take)[0])
        take[1][-1] = 0.45
        self.assertIn('no local contrast', _compare(ref, take)[0])

    def test_mismatched_phrases(self):
        ref = ('k a m i'.split(), [0.99]*4)
        take = ('h o N'.split(), [0.99]*3)
        self.assertIn('Check the selected phrase', _compare(ref, take)[0])

    def test_closure_differences(self):
        short = ('k i t e'.split(), [0.99]*4)
        long = ('k i cl t e'.split(), [0.99]*5)
        self.assertIn('Possible extra /cl/', _compare(short, long)[0])
        self.assertIn('Listen for /cl/', _compare(long, short)[0])
