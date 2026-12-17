CREATE DATABASE IF NOT EXISTS travel_pk
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;
USE travel_pk;

CREATE TABLE IF NOT EXISTS partners (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS partner_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  partner_id VARCHAR(64) NOT NULL,
  token_hash BINARY(32) NOT NULL UNIQUE,
  scopes JSON NOT NULL,
  expires_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_partner_token_partner FOREIGN KEY (partner_id) REFERENCES partners(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS fare_offers (
  id VARCHAR(36) PRIMARY KEY,
  flight_number VARCHAR(16) NOT NULL,
  origin CHAR(3) NOT NULL,
  destination CHAR(3) NOT NULL,
  departure_at DATETIME NOT NULL,
  arrival_at DATETIME NOT NULL,
  base_fare_paisa BIGINT UNSIGNED NOT NULL,
  taxes_paisa BIGINT UNSIGNED NOT NULL,
  seats_left INT UNSIGNED NOT NULL,
  fare_rules JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_fares_nonnegative CHECK (base_fare_paisa >= 0 AND taxes_paisa >= 0),
  INDEX idx_fares_route_departure (origin, destination, departure_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS bookings (
  id CHAR(36) PRIMARY KEY,
  hold_reference CHAR(10) NOT NULL UNIQUE,
  offer_id VARCHAR(36) NOT NULL,
  customer_name VARCHAR(120) NOT NULL,
  customer_email VARCHAR(254) NOT NULL,
  customer_phone VARCHAR(32) NOT NULL,
  offer_snapshot JSON NOT NULL,
  amount_paisa BIGINT UNSIGNED NOT NULL,
  state VARCHAR(32) NOT NULL,
  pnr VARCHAR(12) NULL UNIQUE,
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_booking_offer FOREIGN KEY (offer_id) REFERENCES fare_offers(id),
  INDEX idx_booking_state (state)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS holds (
  id CHAR(36) PRIMARY KEY,
  booking_id CHAR(36) NOT NULL UNIQUE,
  status VARCHAR(16) NOT NULL,
  expires_at DATETIME NOT NULL,
  seats_released_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_hold_booking FOREIGN KEY (booking_id) REFERENCES bookings(id),
  INDEX idx_hold_expiry_status (status, expires_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS customer_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  booking_id CHAR(36) NOT NULL,
  token_hash BINARY(32) NOT NULL UNIQUE,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_customer_token_booking FOREIGN KEY (booking_id) REFERENCES bookings(id),
  INDEX idx_customer_token_booking (booking_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS payments (
  id CHAR(36) PRIMARY KEY,
  booking_id CHAR(36) NOT NULL,
  provider_reference VARCHAR(80) NOT NULL UNIQUE,
  amount_paisa BIGINT UNSIGNED NOT NULL,
  status VARCHAR(20) NOT NULL,
  webhook_event_id VARCHAR(100) NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_payment_booking FOREIGN KEY (booking_id) REFERENCES bookings(id),
  INDEX idx_payment_booking_status (booking_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS idempotency_records (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  partner_id VARCHAR(64) NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  request_hash BINARY(32) NOT NULL,
  response_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_partner_idempotency (partner_id, idempotency_key),
  CONSTRAINT fk_idempotency_partner FOREIGN KEY (partner_id) REFERENCES partners(id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS airline_issuance_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  booking_id CHAR(36) NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL,
  last_error VARCHAR(500) NULL,
  next_attempt_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_issuance_booking FOREIGN KEY (booking_id) REFERENCES bookings(id),
  INDEX idx_issuance_retry (status, next_attempt_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS refunds (
  id CHAR(36) PRIMARY KEY,
  booking_id CHAR(36) NOT NULL,
  payment_id CHAR(36) NOT NULL UNIQUE,
  amount_paisa BIGINT UNSIGNED NOT NULL,
  status VARCHAR(20) NOT NULL,
  reason VARCHAR(100) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_refund_booking FOREIGN KEY (booking_id) REFERENCES bookings(id),
  CONSTRAINT fk_refund_payment FOREIGN KEY (payment_id) REFERENCES payments(id)
) ENGINE=InnoDB;

INSERT IGNORE INTO fare_offers
  (id, flight_number, origin, destination, departure_at, arrival_at, base_fare_paisa, taxes_paisa, seats_left, fare_rules)
VALUES
  ('offer-lhe-khi-001', 'PK-302', 'LHE', 'KHI', '2027-01-10 08:15:00', '2027-01-10 10:00:00', 2850000, 615000, 8, '{"refundable":true,"cancellation_fee_paisa":500000,"changes":"Changes allowed with fee before departure","baggage":"20 kg checked baggage"}'),
  ('offer-lhe-khi-002', 'PA-401', 'LHE', 'KHI', '2027-01-10 15:30:00', '2027-01-10 17:20:00', 2490000, 560000, 1, '{"refundable":false,"cancellation_fee_paisa":0,"changes":"Non-refundable; changes subject to airline rules","baggage":"15 kg checked baggage"}'),
  ('offer-khi-dxb-001', 'EK-603', 'KHI', 'DXB', '2027-01-12 02:45:00', '2027-01-12 04:35:00', 4980000, 1120000, 12, '{"refundable":true,"cancellation_fee_paisa":950000,"changes":"Changes allowed; fare difference applies","baggage":"25 kg checked baggage"}'),
  ('offer-khi-dxb-002', 'FZ-332', 'KHI', 'DXB', '2027-01-12 11:10:00', '2027-01-12 13:05:00', 4125000, 875000, 6, '{"refundable":true,"cancellation_fee_paisa":1200000,"changes":"Changes allowed for a fee","baggage":"20 kg checked baggage"}'),
  ('offer-isb-jed-001', 'SV-727', 'ISB', 'JED', '2027-01-15 05:20:00', '2027-01-15 09:00:00', 7350000, 1650000, 5, '{"refundable":false,"cancellation_fee_paisa":0,"changes":"Non-refundable; date changes subject to airline rules","baggage":"30 kg checked baggage"}'),
  ('offer-isb-jed-002', 'PK-741', 'ISB', 'JED', '2027-01-15 19:45:00', '2027-01-16 00:10:00', 6820000, 1480000, 4, '{"refundable":true,"cancellation_fee_paisa":1800000,"changes":"Changes allowed with fee before departure","baggage":"25 kg checked baggage"}');
