# Voiceover recording script

Record these six sections against the 2:40 website walkthrough. Use the start times below as edit points; start the first line near each marker and leave a brief pause before the next section. The existing English captions provide more precise line-by-line timing.

## 0:00–0:29 · Make the ask

Which train should we take? First, match the service day to when you're playing. Every dot is a station. Open Controls, then Ask, and pick a question type. For example, choose Radar, set five miles, and center it on the seekers. The preview shows how many stations a yes or a no would leave, so either answer tells us where to look next. Let's ask.

## 0:29–0:56 · Log the answer

Send the question in your group chat. The app doesn’t send it or track the hider for you. When they say no, select No and tap Log question and eliminate. History keeps the answer. The red area shows what it ruled out. A striped area can still contain a possible station: part of that station’s hiding zone fits the clue. Check Suspects for the stations still in play.

## 0:56–1:22 · Play as the hider

If you’re hiding, you don’t need a board in the app. Run a separate timer and answer in the chat without sending your location. The seekers’ question shows the card reward: this Radar says draw two, keep one. Take those cards from the hider deck. A time bonus adds to your score; a curse can make the search harder if you meet the card’s conditions.

## 1:22–1:58 · More clues and the endgame

Radar isn’t your only tool. Matching asks what you have in common. Measuring compares distances to a feature. Thermometer asks if you got closer after moving. Tentacles can narrow the search to a nearby landmark. Photo gives you a picture to interpret, and Inside can record a floor clue in the endgame. When you have a good station guess, tap Endgame here to focus the board on its zone. That’s your guess, not a confirmation from the app.

## 1:58–2:24 · Save and review

When the hider is found, record the time and bonuses separately. In the app, open settings, tap Reset, then Save and reset. That clears the board for the next hider. On the review page, open the saved round to step back through your clues and see which ones narrowed the search.

## 2:24–2:40 · Play a round

Start by picking a transit map and agreeing on a head start. Then pick a hider, get the chat ready, and try a round. If you’re seeking, remember: ask, log the answer, and follow the clues.

## Replace the placeholder audio

Export the aligned voiceover as one WAV starting at 0:00. From the repo root, run:

```sh
ffmpeg -i public/tutorial/how-to-play.mp4 -i voiceover.wav \
  -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 96k \
  -af apad -shortest -movflags +faststart how-to-play-new.mp4
```

Check that the new audio and captions line up, then replace `public/tutorial/how-to-play.mp4` with `how-to-play-new.mp4`. The command keeps the existing video unchanged and replaces the placeholder voice track.
