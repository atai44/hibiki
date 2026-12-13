# Japanese sound comparison (optional local backend)

`phone_feedback.phone_feedback(reference_wav, take_wav)` accepts two WAV paths or byte strings and returns short English listening prompts. It runs the **same Japanese phoneme recognizer separately on both audio clips**, without using lesson text. Nothing is uploaded. With the recognizer disabled or missing, the app explicitly says it has not scored individual sounds. The static browser version does not run this model.

## Install once

Use the same Python environment as the local app. Install CPU PyTorch, then the remaining packages. On Linux with pip:

```sh
python -m pip install torch --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements-phones.txt
```

Fetch only the data and safetensors weights at the pinned revision. No remote model code or pickled training artifacts are required. The model directory is outside the app so lesson export does not include the weights.

```sh
rev=f5fe07043bcb0b77a86faf72ac6d8fc1ae558f99
repo=prj-beatrice/japanese-hubert-base-phoneme-ctc-v4
model_dir="$HOME/.cache/japanese-phones/$rev"
mkdir -p "$model_dir"
for file in config.json vocab.json model.safetensors; do
  curl --fail --location --retry 2 "https://huggingface.co/$repo/resolve/$rev/$file" -o "$model_dir/$file" || exit 1
done
(cd "$model_dir" && echo '6707669b3b73e5471b7e879d33105f8c1821ccb8ba27048f539bf4d0c2a95d93  model.safetensors' | sha256sum -c -)
export SHADOW_PHONE_MODEL=1
export OMP_NUM_THREADS=2
python scripts/check_phone_feedback.py
```

Start the local app with the same environment. `SHADOW_PHONE_DIR` optionally overrides the directory. No download is attempted at request time. Remove `SHADOW_PHONE_MODEL` to turn it off. The model is loaded once per process and inference is serialized to limit CPU and memory use.

## Model and interpretation

Weights: [Project Beatrice Japanese HuBERT base phoneme CTC v4](https://huggingface.co/prj-beatrice/japanese-hubert-base-phoneme-ctc-v4/tree/f5fe07043bcb0b77a86faf72ac6d8fc1ae558f99), Apache-2.0, fine-tuned from `rinna/japanese-hubert-base` using ReazonSpeech. The weights alone occupy about 378 MB. Input is mono 16 kHz; samples keep their original amplitude scale, with quiet padding at either end. Greedy CTC decoding collapses consecutive repeats before removing blank/pause/silence labels. Devoiced `I` and `U` are compared with `i` and `u` rather than flagged as pronunciation errors. Symbols are Japanese model labels, not IPA: `N` is the moraic nasal, `cl` is the closure before a geminate, and `sh` represents the consonant in *shi*.

The comparer finds shared runs of recognized sounds, then calls out at most two short, locally confident differences. An insertion or deletion also needs confident neighboring sounds. Quiet, heavily clipped, very short/long, low-confidence, and grossly mismatched clips get no sound-level corrections. Thresholds are heuristics, not calibrated probabilities of a learner making a mistake. A model trained on Japanese speech can mishear learners, unfamiliar speakers, music, or overlapping dialogue; repetition can also make the aligned location ambiguous. Agreement does not certify pronunciation, pitch accent, vowel length, or natural timing. The smoke test verifies real inference and comparison behavior, not learner-assessment accuracy.
