// What a problem is called and what to do about it, in one place. The dashboard (index.html), its copy button and the
// video room screen (room.html) all read from here, so they never describe the same problem two ways.
// Each entry: head = what is wrong, line = what to do, sev = 0 viewers or the main recording are at risk now,
// 1 a copy, a backup or a language is missing, 2 worth a look.
(function (g) {
  function space(t) { var q = /^(\d+):(\d+)/.exec(String(t || '')); return !q ? '' : +q[1] ? +q[1] + 'h ' + +q[2] + 'm' : +q[2] + ' minutes'; }
  var safe = ' OBS is recording, so there’s still a copy.';
  function W(head, line, sev) { return { head: head, line: line, sev: sev }; }
  g.WORDS = {
    space: space,
    quiet: function (when) { return W('The church Mac has gone quiet', 'It last reported ' + (when || 'a while ago') + '. Check that the Mac is awake and Companion is open.', 1); },
    nothing: function () { return W('Nothing is streaming', 'Viewers have no picture. Start the stream on the ATEM, then Start Streaming in OBS on the church Mac.', -1); },
    atemAway: function () { return W('The ATEM isn’t answering', 'Companion can’t reach the ATEM. Check that it’s on and plugged into the network.', 1); },
    atemOff: function () { return W('The ATEM isn’t streaming', 'Start the stream on the ATEM.', 0); },
    // atemBack: the ATEM is streaming again, but Restream stays on the backup until someone sends it back
    backup: function (since, atemBack) { return W('Viewers are on the backup', 'OBS has carried the stream' + (since ? ' since ' + since : '') + ', and viewers are fine. ' + (atemBack ? 'The ATEM is streaming again: hold Return to ATEM in Companion to switch back.' : 'Start the ATEM’s stream again, then hold Return to ATEM in Companion.'), 1); },
    slowNet: function () { return W('The ATEM’s upload is falling behind', 'The church’s internet isn’t keeping up, so viewers may see buffering. Check the network connection.', 1); },
    obsAway: function () { return W('OBS isn’t answering', 'Open OBS on the church Mac.', 1); },
    obsOff: function () { return W('The OBS backup isn’t streaming', 'Press Start Streaming in OBS on the church Mac, so there’s a backup.', 1); },
    obsRec: function () { return W('OBS isn’t recording', 'Press Start Recording in OBS on the church Mac.', 1); },
    hdOff: function (left, obsRec) { return W('The HyperDeck isn’t recording', 'Press record on the HyperDeck.' + (space(left) ? ' It has ' + space(left) + ' of space.' : '') + (obsRec ? safe : ''), 0); },
    hdNoSsd: function (obsRec) { return W('The HyperDeck has no SSD', 'Put the SSD back in the HyperDeck.' + (obsRec ? safe : ''), 0); },
    hdAway: function () { return W('The HyperDeck isn’t answering', 'Check that it’s on and plugged into the network.', 1); },
    spAway: function () { return W('The Spanish Mac isn’t answering', 'Check that it’s awake and OBS is open.', 1); },
    spOff: function () { return W('The Spanish stream isn’t on', 'Press Start Streaming in OBS on the Spanish Mac.', 1); },
    noSound: function () { return W('The stream has no sound', 'Check the feed from the soundboard to the ATEM and the HyperDeck.', 0); },
    micQuiet: function () { return W('The interpreter’s mic is silent', 'Check that the mic is on and reaching the Spanish Mac.', 1); }
  };
})(typeof window !== 'undefined' ? window : globalThis);
