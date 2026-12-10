export function bedsText(beds) {
  return beds.map(row => row.from === row.to ? String(row.from) : row.from + '–' + row.to).join('、');
}

export function liters(value) {
  return (value ?? 0) + ' 升';
}

export const claimWords = {
  declared: '待核定', approved: '共同保苗', remainder: '本组剩余', merged: '已并入核定',
};

export function claimWord(status) {
  return claimWords[status] ?? status;
}

export const tripWords = {
  reserved: '已预约', loaded: '已取水', delivered: '已送达', closed: '已回井', cancelled: '已撤回',
};

export function tripWord(status) {
  return tripWords[status] ?? status;
}
