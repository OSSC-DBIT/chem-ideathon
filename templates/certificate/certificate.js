// Fills in the participant's name from the address: certificate.html?name=Asha%20Rao
(() => {
  const name = new URLSearchParams(window.location.search).get('name');
  if (name && name.trim()) document.getElementById('participant-name').textContent = name.trim().slice(0, 80);
})();
