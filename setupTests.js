import "css.escape";

// jsdom returns the element that was added first if an ID is used twice,
// browsers return the first one in the document.
Document.prototype.getElementById = function (id) {
  return id ? this.querySelector(`[id="${CSS.escape(id)}"]`) : null;
};
