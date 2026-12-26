- **bundle-memory:** A core that somebody committed is also taken while a message is held for its Memory Review. Before, that
  Review could not start, and after its attempts the window moved past the stretch as a gap.
- **bundle-memory:** The pause before step 2 of an Idle Review is not made longer by a clock that was put back.
- **bundle-memory:** A core that somebody commits during the very first look of a session is taken by that look. Before, the look
  refused it (`main-not-validated`), and a message held for its Review could lose its stretch to a gap before the next one.
