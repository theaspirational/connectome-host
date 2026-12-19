- Bundle Memory Review (Read-Before-Write): a search that reaches its hit
  cap is now a valid bounded result, marked `capped` with a caveat that more
  matching notes may exist and that the result does not show that no
  duplicate exists. Before, every capped search counted as incomplete, which
  blocked every create in a bundle bigger than the cap. A duplicate ranked
  below the shown hits can go unseen.
