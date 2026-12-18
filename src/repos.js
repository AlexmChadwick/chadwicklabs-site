// Repo picker: Escape and click-outside close the disclosure. Without JS it still opens and closes natively.
(function () {
  var pickers = document.querySelectorAll("details.repos__pick");
  if (!pickers.length) return;

  function close(d, refocus) {
    if (!d.open) return;
    d.open = false;
    if (refocus) d.querySelector("summary").focus();
  }

  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape") return;
    pickers.forEach(function (d) {
      close(d, d.contains(document.activeElement));
    });
  });

  document.addEventListener("pointerdown", function (e) {
    pickers.forEach(function (d) {
      if (!d.contains(e.target)) close(d, false);
    });
  });

  // Close when keyboard focus leaves the picker.
  pickers.forEach(function (d) {
    d.addEventListener("focusout", function (e) {
      if (e.relatedTarget && !d.contains(e.relatedTarget)) close(d, false);
    });
  });
})();
