fetch('/api/products')
  .then((r) => r.json())
  .then((items) => {
    document.getElementById('root').textContent = items.map((i) => i.name).join(', ');
  });
