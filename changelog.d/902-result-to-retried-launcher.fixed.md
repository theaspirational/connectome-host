- When a subagent's attempt fails and its run is retried, the results of
  subagents that an earlier attempt launched now reach the attempt that is
  running when they come, and the ones after it (#902). Before, such a result
  was only held, or, from a subagent that was itself retried or first got a
  slot after the launching attempt had ended, went to the agent above. A held
  result stays held too, like those that come between two attempts (#469). One
  from such a retried subagent still goes to the agent above if it comes while
  no attempt of its launcher's run is running.
